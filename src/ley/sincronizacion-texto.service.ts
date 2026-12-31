import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { VersionLey } from './version-ley.entity';
import { Articulo } from '../normativa/articulo.entity';
import { Disposicion } from '../normativa/disposicion.entity';
import { SubrayadoArticulo } from '../normativa/subrayado-articulo.entity';
import { Seccion } from '../normativa/seccion.entity';
import { Capitulo } from '../normativa/capitulo.entity';
import { Titulo } from '../normativa/titulo.entity';
import { claveArticulo, normalizarContenido, relocalizarFragmento } from './texto-legal.util';
import { NoticiaDeCambio, NoticiaService } from '../noticia/noticia.service';
import { CambiosLey, mismoTexto } from '../noticia/cambios-ley.util';

type NodoJson = { numero?: string | null; nombre?: string | null };
interface ArticuloJson { numero: string; titulo?: string | null; contenido: string; ruta?: string; nodos?: { titulo?: NodoJson; capitulo?: NodoJson; seccion?: NodoJson } }
/** Dónde cuelga un artículo de la app: exactamente uno de los tres. */
type Contenedor = { campo: 'seccion' | 'capitulo' | 'tituloRef'; id: string };
interface DisposicionJson { categoria: string; etiqueta?: string | null; contenido: string }
export interface EstructuraJson { libros?: any[]; titulos?: any[]; disposiciones?: DisposicionJson[] }

export interface ResultadoActualizacion {
  aplicado: boolean;
  articulos: {
    enApp: number;
    enJson: number;
    aCambiar: number;
    sinCambios: number;
    rubricasCambiadas: number;
    soloEnApp: string[];   // no vienen en el JSON: no se tocan
    soloEnJson: string[];  // no existen en la app y no se pueden colocar: no se crean
    creados: string[];     // no existían: se crean junto a su vecino del JSON (mismo título/capítulo/sección)
  };
  disposiciones: { aCambiar: number; sinCambios: number; nuevas: number; soloEnApp: string[] };
  subrayados: { recolocados: number; noEncontrados: number };
  // ⭐ Títulos, capítulos y secciones cuyo número o nombre cambia (p. ej. "2.ª" «bis De la…» → "2.ª bis" «De la…»)
  estructura: { aCambiar: number; cambios: string[] };
  muestras: { numero: string; antes: string; despues: string }[];
  // ⭐ Solo al aplicar: noticias en borrador creadas (o ampliadas) para revisar y publicar.
  // null = los cambios se han guardado, pero la noticia no se pudo crear.
  noticias?: NoticiaDeCambio[] | null;
}

/**
 * "Actualizar desde JSON": aplica un JSON corregido a una versión de ley que
 * YA está subida, SIN borrar nada. Empareja los artículos por número y solo
 * cambia texto y rúbrica, así que conservan su ID y con él las preguntas de
 * test, flashcards, notas, subrayados (que se recolocan) y vínculos con temas.
 *
 * Por defecto es una simulación (aplicar=false). Con aplicar=true todo se
 * guarda en una única transacción: o se aplica entero o no se aplica nada.
 */
@Injectable()
export class SincronizacionTextoService {
  private readonly logger = new Logger(SincronizacionTextoService.name);

  constructor(
    @InjectRepository(VersionLey)
    private readonly versionRepo: Repository<VersionLey>,
    @InjectRepository(Articulo)
    private readonly articuloRepo: Repository<Articulo>,
    @InjectRepository(Disposicion)
    private readonly disposicionRepo: Repository<Disposicion>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly noticiaService: NoticiaService,
  ) {}

  async actualizarDesdeJson(versionId: string, estructura: EstructuraJson, aplicar = false): Promise<ResultadoActualizacion> {
    const version = await this.versionRepo.findOne({ where: { id: versionId }, relations: ['ley'] });
    if (!version) throw new NotFoundException(`Versión ${versionId} no encontrada`);
    if (!estructura || typeof estructura !== 'object') throw new BadRequestException('JSON vacío o inválido');

    const articulosJson = this.aplanarArticulos(estructura);
    if (!articulosJson.length && !(estructura.disposiciones ?? []).length) {
      throw new BadRequestException('El JSON no trae artículos ni disposiciones');
    }

    const articulosBd = await this.articulosDeVersion(versionId);
    if (!articulosBd.length) {
      throw new BadRequestException('Esta versión aún no tiene artículos: usa "Importar JSON" para la primera carga');
    }
    const disposicionesBd = await this.disposicionRepo.find({ where: { versionLey: { id: versionId } as any } });

    const r: ResultadoActualizacion = {
      aplicado: aplicar,
      articulos: { enApp: articulosBd.length, enJson: articulosJson.length, aCambiar: 0, sinCambios: 0, rubricasCambiadas: 0, soloEnApp: [], soloEnJson: [], creados: [] },
      disposiciones: { aCambiar: 0, sinCambios: 0, nuevas: 0, soloEnApp: [] },
      subrayados: { recolocados: 0, noEncontrados: 0 },
      estructura: { aCambiar: 0, cambios: [] },
      muestras: [],
    };

    // ── Plan de cambios (se calcula igual en simulación y al aplicar) ──
    const porClave = new Map<string, ArticuloJson>();
    for (const a of articulosJson) porClave.set(claveArticulo(a.numero), a);

    // ⭐ Lo que irá en la noticia (sin los cambios que solo son de espacios, comillas o guiones)
    const novedades: CambiosLey = { articulos: [], disposiciones: [] };
    const cambiosArt: { id: string; contenido?: string; titulo?: string }[] = [];
    const clavesBd = new Set<string>();
    for (const art of articulosBd) {
      const clave = claveArticulo(art.numero);
      clavesBd.add(clave);
      const nuevo = porClave.get(clave);
      if (!nuevo) { r.articulos.soloEnApp.push(art.numero); continue; }

      const contenido = normalizarContenido(nuevo.contenido);
      const titulo = (nuevo.titulo ?? '').trim();
      const cambio: { id: string; contenido?: string; titulo?: string } = { id: art.id };
      if (contenido && contenido !== art.contenido) cambio.contenido = contenido;
      if (titulo && titulo !== (art.titulo ?? '')) { cambio.titulo = titulo; r.articulos.rubricasCambiadas++; }

      if (cambio.contenido === undefined && cambio.titulo === undefined) { r.articulos.sinCambios++; continue; }
      r.articulos.aCambiar++;
      cambiosArt.push(cambio);
      if ((cambio.contenido !== undefined && !mismoTexto(cambio.contenido, art.contenido))
        || (cambio.titulo !== undefined && !mismoTexto(cambio.titulo, art.titulo))) {
        novedades.articulos.push({ id: art.id, numero: art.numero });
      }
      if (cambio.contenido !== undefined && r.muestras.length < 5) {
        r.muestras.push({ numero: art.numero, antes: art.contenido, despues: contenido });
      }
    }
    // ⭐ Artículos que vienen en el JSON y no existen en la app (p. ej. LO 2/1979, arts. 100-102,
    // que en la primera carga iban pegados al 99): se crean en el mismo título/capítulo/sección
    // que su vecino del JSON, justo detrás del anterior (o delante del siguiente). Solo si el vecino
    // está en el mismo sitio de la estructura en el JSON; si no, se avisa y no se crean.
    const nuevosArt = this.planificarNuevos(articulosJson, articulosBd, clavesBd, r);
    const cambiosEstructura = await this.planificarEstructura(articulosBd, porClave, r);

    const claveDisp = (categoria: string, etiqueta?: string | null) =>
      `${(categoria ?? '').toLowerCase().trim()}|${(etiqueta ?? '').toLowerCase().trim()}`;
    const dispBd = new Map(disposicionesBd.map((d) => [claveDisp(d.categoria, d.etiqueta), d]));
    const dispJsonClaves = new Set<string>();
    const cambiosDisp: { id: string; contenido: string }[] = [];
    const nuevasDisp: DisposicionJson[] = [];
    for (const d of estructura.disposiciones ?? []) {
      const clave = claveDisp(d.categoria, d.etiqueta);
      dispJsonClaves.add(clave);
      const existente = dispBd.get(clave);
      const contenido = normalizarContenido(d.contenido);
      if (!existente) {
        nuevasDisp.push({ ...d, contenido });
        r.disposiciones.nuevas++;
        novedades.disposiciones.push({ categoria: d.categoria, etiqueta: d.etiqueta, estado: 'nuevo' });
        continue;
      }
      if (contenido === existente.contenido) { r.disposiciones.sinCambios++; continue; }
      cambiosDisp.push({ id: existente.id, contenido });
      if (!mismoTexto(contenido, existente.contenido)) novedades.disposiciones.push({ categoria: d.categoria, etiqueta: d.etiqueta });
      r.disposiciones.aCambiar++;
    }
    for (const d of disposicionesBd) {
      if (!dispJsonClaves.has(claveDisp(d.categoria, d.etiqueta))) r.disposiciones.soloEnApp.push(`${d.categoria} ${d.etiqueta ?? ''}`.trim());
    }

    if (!aplicar) return r;

    // ── Aplicar en una sola transacción ──
    await this.dataSource.transaction(async (m: EntityManager) => {
      for (const c of cambiosArt) {
        const { id, ...datos } = c;
        await m.update(Articulo, id, datos);
        if (datos.contenido !== undefined) await this.recolocarSubrayados(m, id, datos.contenido, r);
      }
      // Nuevos artículos: se abre hueco en el orden del contenedor y se insertan
      for (const n of nuevosArt) {
        const pos = n.ancla.tipo === 'despues' ? n.ancla.ref.orden + 1 : n.ancla.ref.orden;
        const { campo, id } = n.ancla.ref.contenedor;
        await m.createQueryBuilder().update(Articulo).set({ orden: () => 'orden + 1' })
          .where(`"${campo}Id" = :id AND orden >= :pos`, { id, pos }).execute();
        for (const ref of n.vecinos) if (ref.contenedor.campo === campo && ref.contenedor.id === id && ref.orden >= pos) ref.orden++;
        const creado: any = await m.save(m.create(Articulo, {
          orden: pos,
          numero: n.json.numero,
          titulo: (n.json.titulo ?? '').trim() || undefined,
          contenido: normalizarContenido(n.json.contenido),
          vigente: true,
          pesoExamen: 1,
          [campo]: { id } as any,
        } as any));
        n.propio.orden = pos;
        novedades.articulos.push({ id: creado.id, numero: n.json.numero, estado: 'nuevo' });
      }
      for (const c of cambiosEstructura) await m.update(c.entidad as any, c.id, { numero: c.numero, nombre: c.nombre });
      for (const c of cambiosDisp) await m.update(Disposicion, c.id, { contenido: c.contenido });
      let orden = disposicionesBd.reduce((max, d) => Math.max(max, d.orden ?? 0), 0);
      for (const d of nuevasDisp) {
        await m.save(m.create(Disposicion, {
          categoria: d.categoria as any,
          etiqueta: d.etiqueta || undefined,
          contenido: d.contenido,
          orden: ++orden,
          versionLey: { id: versionId } as any,
        }));
      }
    });

    this.logger.log(
      `Actualizar desde JSON ${version.ley?.nombre ?? ''} v${version.version}: ` +
        `${r.articulos.aCambiar} artículos (${r.articulos.creados.length} nuevos), ${r.estructura.aCambiar} títulos/capítulos/secciones y ${r.disposiciones.aCambiar + r.disposiciones.nuevas} disposiciones`,
    );

    // Fuera de la transacción: si la noticia falla, la ley se queda actualizada igualmente
    try {
      r.noticias = await this.noticiaService.registrarCambiosDeLey(versionId, novedades);
    } catch (e: any) {
      this.logger.error(`No se pudo crear la noticia del cambio de ley (versión ${versionId}): ${e?.message}`);
      r.noticias = null;
    }
    return r;
  }

  // ─── helpers ─────────────────────────────────────────────

  /** Recorre libros/títulos/capítulos/secciones del JSON y devuelve todos los artículos,
   *  cada uno con su `ruta` (dónde cuelga) para saber si dos vecinos van en el mismo sitio. */
  private aplanarArticulos(e: EstructuraJson): ArticuloJson[] {
    const out: ArticuloJson[] = [];
    const n = (x: any, i: number) => `${x?.numero ?? ''}~${x?.nombre ?? ''}~${i}`;
    const add = (arts: any[], ruta: string, nodos: ArticuloJson['nodos']) => { for (const a of arts ?? []) out.push({ ...a, ruta, nodos }); };
    const deTitulo = (t: any, rt: string) => {
      add(t?.articulos, rt, { titulo: t });
      (t?.capitulos ?? []).forEach((c: any, ci: number) => {
        const rc = `${rt}|C${n(c, ci)}`;
        add(c?.articulos, rc, { titulo: t, capitulo: c });
        (c?.secciones ?? []).forEach((s: any, si: number) => add(s?.articulos, `${rc}|S${n(s, si)}`, { titulo: t, capitulo: c, seccion: s }));
      });
    };
    (e.libros ?? []).forEach((l: any, li: number) => (l?.titulos ?? []).forEach((t: any, ti: number) => deTitulo(t, `L${li}|T${n(t, ti)}`)));
    (e.titulos ?? []).forEach((t: any, ti: number) => deTitulo(t, `L-|T${n(t, ti)}`));
    return out.filter((a) => a && a.numero != null);
  }

  /** ⭐ Número y nombre de los títulos, capítulos y secciones: cada artículo emparejado dice en qué
   *  sección/capítulo/título de la app está y en cuál del JSON; si difieren, se corrigen. Si dos
   *  artículos del mismo nodo de la app traen nombres distintos en el JSON (estructura reordenada),
   *  ese nodo no se toca. */
  private async planificarEstructura(articulosBd: Articulo[], porClave: Map<string, ArticuloJson>, r: ResultadoActualizacion) {
    const ids = { seccion: new Set<string>(), capitulo: new Set<string>(), titulo: new Set<string>() };
    for (const a of articulosBd as any[]) {
      if (a.seccion) ids.seccion.add(a.seccion);
      if (a.capitulo) ids.capitulo.add(a.capitulo);
      if (a.tituloRef) ids.titulo.add(a.tituloRef);
    }
    const secciones = ids.seccion.size ? await this.dataSource.getRepository(Seccion).createQueryBuilder('s')
      .where('s.id IN (:...ids)', { ids: [...ids.seccion] }).loadAllRelationIds({ relations: ['capitulo'] }).getMany() : [];
    for (const s of secciones as any[]) if (s.capitulo) ids.capitulo.add(s.capitulo);
    const capitulos = ids.capitulo.size ? await this.dataSource.getRepository(Capitulo).createQueryBuilder('c')
      .where('c.id IN (:...ids)', { ids: [...ids.capitulo] }).loadAllRelationIds({ relations: ['tituloRef'] }).getMany() : [];
    for (const c of capitulos as any[]) if (c.tituloRef) ids.titulo.add(c.tituloRef);
    const titulos = ids.titulo.size ? await this.dataSource.getRepository(Titulo).findBy([...ids.titulo].map((id) => ({ id }))) : [];
    const sMap = new Map<string, any>(secciones.map((x: any) => [x.id, x]));
    const cMap = new Map<string, any>(capitulos.map((x: any) => [x.id, x]));
    const tMap = new Map<string, any>(titulos.map((x: any) => [x.id, x]));

    const norm = (v: any) => (v == null ? '' : String(v).trim());
    const propuesta = new Map<string, { entidad: any; tipo: string; bd: any; numero: string | null; nombre: string; conflicto: boolean }>();
    const proponer = (entidad: any, tipo: string, bd: any, js?: NodoJson) => {
      if (!bd || !js) return;
      const numero = norm(js.numero) || null;
      const nombre = norm(js.nombre);
      const k = `${tipo}|${bd.id}`;
      const prev = propuesta.get(k);
      if (prev) { if (prev.numero !== numero || prev.nombre !== nombre) prev.conflicto = true; return; }
      propuesta.set(k, { entidad, tipo, bd, numero, nombre, conflicto: false });
    };
    for (const a of articulosBd as any[]) {
      const js = porClave.get(claveArticulo(a.numero));
      if (!js?.nodos) continue;
      const sec = a.seccion ? sMap.get(a.seccion) : null;
      const cap = a.capitulo ? cMap.get(a.capitulo) : sec?.capitulo ? cMap.get(sec.capitulo) : null;
      const tit = a.tituloRef ? tMap.get(a.tituloRef) : cap?.tituloRef ? tMap.get(cap.tituloRef) : null;
      // Solo si el artículo está al mismo nivel en la app y en el JSON
      if (!!sec !== !!js.nodos.seccion || !!cap !== !!js.nodos.capitulo) continue;
      proponer(Seccion, 'Sección', sec, js.nodos.seccion);
      proponer(Capitulo, 'Capítulo', cap, js.nodos.capitulo);
      proponer(Titulo, 'Título', tit, js.nodos.titulo);
    }
    const cambios: { entidad: any; id: string; numero: string | null; nombre: string }[] = [];
    for (const p of propuesta.values()) {
      if (p.conflicto || !p.nombre) continue;
      if ((norm(p.bd.numero) || null) === p.numero && norm(p.bd.nombre) === p.nombre) continue;
      cambios.push({ entidad: p.entidad, id: p.bd.id, numero: p.numero, nombre: p.nombre });
      r.estructura.cambios.push(`${p.tipo} ${norm(p.bd.numero)} «${norm(p.bd.nombre)}» → ${p.numero ?? ''} «${p.nombre}»`);
    }
    r.estructura.aCambiar = cambios.length;
    return cambios;
  }

  /** Decide dónde va cada artículo del JSON que no existe en la app. */
  private planificarNuevos(articulosJson: ArticuloJson[], articulosBd: Articulo[], clavesBd: Set<string>, r: ResultadoActualizacion) {
    type Ref = { orden: number; contenedor: Contenedor };
    const contenedorDe = (a: any): Contenedor | null =>
      a.seccion ? { campo: 'seccion', id: a.seccion } : a.capitulo ? { campo: 'capitulo', id: a.capitulo } : a.tituloRef ? { campo: 'tituloRef', id: a.tituloRef } : null;
    const refs = new Map<string, Ref>();
    for (const a of articulosBd) {
      const c = contenedorDe(a);
      if (c) refs.set(claveArticulo(a.numero), { orden: a.orden, contenedor: c });
    }
    const vecinos = [...refs.values()];
    const nuevos: { json: ArticuloJson; ancla: { tipo: 'despues' | 'antes'; ref: Ref }; propio: Ref; vecinos: Ref[] }[] = [];
    articulosJson.forEach((a, i) => {
      const clave = claveArticulo(a.numero);
      if (clavesBd.has(clave) || refs.has(clave)) return;
      const prev = articulosJson[i - 1];
      const next = articulosJson[i + 1];
      let ancla: { tipo: 'despues' | 'antes'; ref: Ref } | null = null;
      if (prev && prev.ruta === a.ruta && refs.has(claveArticulo(prev.numero))) ancla = { tipo: 'despues', ref: refs.get(claveArticulo(prev.numero))! };
      else if (next && next.ruta === a.ruta && clavesBd.has(claveArticulo(next.numero))) ancla = { tipo: 'antes', ref: refs.get(claveArticulo(next.numero))! };
      if (!ancla) { r.articulos.soloEnJson.push(a.numero); return; }
      // Su propia referencia (el orden real se fija al insertar) para que el siguiente nuevo vaya detrás
      const propio: Ref = { orden: ancla.tipo === 'despues' ? ancla.ref.orden + 1 : ancla.ref.orden, contenedor: ancla.ref.contenedor };
      refs.set(clave, propio);
      vecinos.push(propio);
      nuevos.push({ json: a, ancla, propio, vecinos });
      r.articulos.creados.push(a.numero);
    });
    return nuevos;
  }

  private async articulosDeVersion(versionId: string): Promise<Articulo[]> {
    // Mismo patrón que normativa.service (artículo bajo título, capítulo o sección)
    return this.articuloRepo
      .createQueryBuilder('a')
      .leftJoin('a.capitulo', 'c')
      .leftJoin('c.tituloRef', 't')
      .leftJoin('a.tituloRef', 'tr')
      .leftJoin('a.seccion', 's')
      .leftJoin('s.capitulo', 'sc')
      .leftJoin('sc.tituloRef', 'st')
      .where('(t.versionLey = :vId OR tr.versionLey = :vId OR st.versionLey = :vId)', { vId: versionId })
      .orderBy('a.orden', 'ASC')
      // ⭐ Con los IDs de su sección/capítulo/título, para colocar los artículos nuevos
      .loadAllRelationIds({ relations: ['capitulo', 'seccion', 'tituloRef'] })
      .getMany();
  }

  private async recolocarSubrayados(m: EntityManager, articuloId: string, contenido: string, r: ResultadoActualizacion) {
    const subrayados = await m.find(SubrayadoArticulo, { where: { articulo: { id: articuloId } as any } });
    for (const s of subrayados) {
      const pos = relocalizarFragmento(contenido, s.textoSeleccionado, s.inicio);
      if (!pos) { r.subrayados.noEncontrados++; continue; }
      await m.update(SubrayadoArticulo, s.id, {
        inicio: pos[0],
        fin: pos[1],
        textoSeleccionado: contenido.slice(pos[0], pos[1]),
      });
      r.subrayados.recolocados++;
    }
  }
}
