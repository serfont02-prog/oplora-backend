import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Pago } from './pago.entity';
import { PagoService, sumarMeses } from './pago.service';
import { enviarCorreo, escaparHtml, plantillaCorreo } from '../common/helpers/correo.helper';
import { inicioDiaMadridDesplazado } from '../common/helpers/dia.helper';

const DIAS_DESISTIMIENTO = 14;
const DIA = 24 * 60 * 60 * 1000;
const euros = (c: number) => (c / 100).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
const fechaHora = (d: Date) => d.toLocaleString('es-ES', { timeZone: 'Europe/Madrid', dateStyle: 'long', timeStyle: 'short' });

type DatosPago = Pick<Pago, 'tipo' | 'meses' | 'importeCentimos' | 'accesoDesde' | 'accesoHastaResultante' | 'creadoEn'>;

/** Tiempo que cubre el pago. En la suscripción, el mes que se paga. */
function periodo(p: DatosPago): { desde: Date; hasta: Date } | null {
  if (p.tipo === 'suscripcion') return { desde: p.creadoEn, hasta: sumarMeses(p.creadoEn, 1) };
  if (!p.accesoHastaResultante) return null;
  return { desde: p.accesoDesde ?? sumarMeses(p.accesoHastaResultante, -p.meses), hasta: p.accesoHastaResultante };
}

/** Lo pagado menos la parte del tiempo ya disfrutado, redondeado a favor del cliente. */
export function devolucionCentimos(p: DatosPago, ahora = new Date()): number {
  const t = periodo(p);
  if (!t) return 0;
  const total = t.hasta.getTime() - t.desde.getTime();
  const queda = t.hasta.getTime() - Math.max(ahora.getTime(), t.desde.getTime());
  if (total <= 0 || queda <= 0) return 0;
  return Math.min(p.importeCentimos, Math.ceil((p.importeCentimos * queda) / total));
}

/** Primer instante en que ya no se puede desistir: acaba el día 14 (hora de España). */
export const finPlazo = (pagadoEn: Date) => inicioDiaMadridDesplazado(DIAS_DESISTIMIENTO + 1, pagadoEn);

/**
 * ⭐ Derecho de desistimiento (condiciones, apartado 6). La app registra la petición, quita el acceso
 * de esa compra, cancela la renovación y envía el justificante. El dinero lo devuelve el admin desde
 * Stripe: le llega un ticket en Soporte con el importe (y un correo, si está EMAIL_AVISOS).
 */
@Injectable()
export class DesistimientoService {
  private readonly logger = new Logger(DesistimientoService.name);

  constructor(
    @InjectRepository(Pago) private readonly pagoRepo: Repository<Pago>,
    private readonly pagos: PagoService,
  ) {}

  /** Historial de pagos, con lo que se devolvería si desistiera ahora (null si ya no puede). */
  async misPagos(usuarioId: string) {
    const lista = await this.pagoRepo.find({
      where: { usuario: { id: usuarioId } },
      order: { creadoEn: 'DESC' },
      take: 24,
    });
    const ahora = new Date();
    return lista.map((p) => ({
      id: p.id,
      tipo: p.tipo,
      meses: p.meses,
      importeCentimos: p.importeCentimos,
      creadoEn: p.creadoEn,
      accesoHastaResultante: p.accesoHastaResultante,
      desistidoEn: p.desistidoEn,
      desistimiento: this.puede(p, lista, ahora)
        ? { devolucionCentimos: devolucionCentimos(p, ahora), hasta: new Date(finPlazo(p.creadoEn).getTime() - 1) }
        : null,
    }));
  }

  private puede(p: Pago, todos: Pago[], ahora: Date): boolean {
    if (p.desistidoEn || p.importeCentimos <= 0 || ahora >= finPlazo(p.creadoEn)) return false;
    // En el mensual solo vale para el primer cobro: las renovaciones no son un contrato nuevo
    if (p.tipo === 'suscripcion') {
      return !todos.some((o) => o.id !== p.id && o.tipo === 'suscripcion' && !o.desistidoEn
        && o.creadoEn < p.creadoEn && p.creadoEn.getTime() - o.creadoEn.getTime() < 40 * DIA);
    }
    return devolucionCentimos(p, ahora) > 0;
  }

  async desistir(usuarioId: string, pagoId: string) {
    const ahora = new Date();
    const r = await this.pagoRepo.manager.transaction(async (m) => {
      // El usuario se bloquea primero (igual que al registrar un pago): dos toques seguidos no cuentan dos veces
      const [u] = await m.query(
        `SELECT email, nombre, "accesoHasta", "stripeSubscriptionId" FROM usuarios WHERE id = $1 FOR UPDATE`, [usuarioId],
      );
      const todos = await m.find(Pago, { where: { usuario: { id: usuarioId } } });
      const p = todos.find((x) => x.id === pagoId);
      if (!u || !p) throw new NotFoundException('Pago no encontrado');
      if (p.desistidoEn) throw new BadRequestException('Ya has desistido de esta compra');
      if (!this.puede(p, todos, ahora)) {
        throw new BadRequestException('El plazo de 14 días para desistir de esta compra ha terminado. Si tienes un problema, escríbenos a Soporte.');
      }
      const devolucion = devolucionCentimos(p, ahora);

      // Acceso: se quita el tiempo que quedaba de esta compra y se adelantan las posteriores
      const inicio = p.accesoDesde ?? periodo(p)!.desde;
      const fin = p.accesoHastaResultante ?? inicio;
      const quitar = Math.max(0, fin.getTime() - Math.max(ahora.getTime(), inicio.getTime()));
      let hasta = new Date((u.accesoHasta ? new Date(u.accesoHasta).getTime() : ahora.getTime()) - quitar);
      for (const o of todos) {
        if (o.id === p.id || o.desistidoEn) continue;
        if (quitar && o.accesoDesde && o.accesoHastaResultante && o.accesoDesde >= fin) {
          await m.update(Pago, o.id, {
            accesoDesde: new Date(o.accesoDesde.getTime() - quitar),
            accesoHastaResultante: new Date(o.accesoHastaResultante.getTime() - quitar),
          });
        }
        // Un mes de suscripción pagado se respeta siempre
        if (o.tipo === 'suscripcion') {
          const finMes = new Date(sumarMeses(o.creadoEn, 1).getTime() + DIA);
          if (finMes > hasta) hasta = finMes;
        }
      }
      if (hasta < ahora) hasta = ahora;
      await m.query(`UPDATE usuarios SET "accesoHasta" = $1 WHERE id = $2`, [hasta, usuarioId]);
      await m.update(Pago, p.id, { desistidoEn: ahora });
      await m.query(
        `INSERT INTO desistimientos ("usuarioId", "stripeId", email, "importeCentimos", "devolucionCentimos", "creadoEn")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [usuarioId, p.stripeId, u.email, p.importeCentimos, devolucion, ahora],
      );
      const plan = p.tipo === 'suscripcion' ? 'Mensual con renovación automática' : `${p.meses} ${p.meses === 1 ? 'mes' : 'meses'}`;
      await m.query(
        `INSERT INTO tickets_soporte ("usuarioId", asunto, mensaje) VALUES ($1, $2, $3)`,
        [usuarioId, `Desistimiento: devolver ${euros(devolucion)}`,
          `Desisto de mi compra de OPLORA (${plan}), pagada el ${fechaHora(p.creadoEn)} por ${euros(p.importeCentimos)}.\n`
          + `Importe a devolver: ${euros(devolucion)}. Plazo: 14 días.\nReferencia del pago: ${p.stripeId}`],
      );
      return { email: u.email as string, nombre: u.nombre as string, plan, pago: p, devolucion, hasta, suscripcionId: p.tipo === 'suscripcion' ? (u.stripeSubscriptionId as string | null) : null };
    });

    // Fuera de la transacción: si Stripe o el correo fallan, el desistimiento ya consta
    let renovacionCancelada = true;
    if (r.suscripcionId) {
      try {
        await this.pagos.cancelarSuscripcion(r.suscripcionId);
        await this.pagoRepo.manager.query(
          `UPDATE usuarios SET "renovacionAutomatica" = false, "stripeSubscriptionId" = NULL WHERE id = $1 AND "stripeSubscriptionId" = $2`,
          [usuarioId, r.suscripcionId],
        );
      } catch (e: any) {
        renovacionCancelada = false;
        this.logger.error(`Desistimiento sin cancelar la suscripción ${r.suscripcionId}: ${e?.message}`);
        await this.pagoRepo.manager.query(
          `INSERT INTO tickets_soporte ("usuarioId", asunto, mensaje) VALUES ($1, $2, $3)`,
          [usuarioId, 'Desistimiento: cancelar la suscripción a mano', `No se ha podido cancelar automáticamente en Stripe la suscripción ${r.suscripcionId}.`],
        );
      }
    }

    const justificanteEnviado = await enviarCorreo({
      para: r.email,
      asunto: 'Hemos recibido tu desistimiento',
      html: plantillaCorreo({
        titulo: 'Tu desistimiento está registrado',
        parrafos: [
          `Hola, ${escaparHtml(r.nombre)}. Este correo es tu justificante.`,
          `<b>Compra:</b> OPLORA, ${escaparHtml(r.plan)}<br><b>Pagada el:</b> ${fechaHora(r.pago.creadoEn)}<br><b>Importe pagado:</b> ${euros(r.pago.importeCentimos)}<br><b>Desistimiento recibido el:</b> ${fechaHora(ahora)}<br><b>Importe a devolver:</b> ${euros(r.devolucion)}`,
          'Te devolveremos el dinero en un máximo de 14 días, por el mismo medio con el que pagaste.',
        ],
        pie: `Referencia: ${escaparHtml(r.pago.stripeId)}`,
      }),
    });
    if (process.env.EMAIL_AVISOS) {
      await enviarCorreo({
        para: process.env.EMAIL_AVISOS,
        asunto: `Desistimiento: devolver ${euros(r.devolucion)}`,
        html: plantillaCorreo({
          titulo: 'Un cliente ha desistido',
          parrafos: [
            `${escaparHtml(r.email)} · ${escaparHtml(r.plan)} · pagó ${euros(r.pago.importeCentimos)}. Hay que devolverle <b>${euros(r.devolucion)}</b> desde Stripe en un máximo de 14 días.`,
            `Referencia: ${escaparHtml(r.pago.stripeId)}${renovacionCancelada ? '' : '<br><b>La suscripción no se ha podido cancelar: hazlo a mano en Stripe.</b>'}`,
          ],
        }),
      });
    }
    return { ok: true, devolucionCentimos: r.devolucion, accesoHasta: r.hasta, email: r.email, justificanteEnviado };
  }
}
