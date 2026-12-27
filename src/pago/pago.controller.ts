import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { Throttle } from '@nestjs/throttler';
import { PagoService } from './pago.service';
import { DesistimientoService } from './desistimiento.service';
import { PLANES } from './planes';

@Controller('pagos')
export class PagoController {
  constructor(
    private readonly service: PagoService,
    private readonly desistimiento: DesistimientoService,
  ) {}

  /** Planes y precios (público) y si los pagos están activados. */
  @Get('planes')
  planes() {
    return { activos: this.service.pagosActivos(), planes: Object.values(PLANES) };
  }

  @Post('checkout')
  @UseGuards(JwtAuthGuard)
  checkout(@Body('plan') plan: string, @Body('aceptaCondiciones') aceptaCondiciones: any, @Request() req: any) {
    // ⭐ Hay que aceptar las condiciones y el inicio inmediato del acceso antes de pagar
    return this.service.crearCheckout(req.user.id, plan, aceptaCondiciones === true);
  }

  @Post('portal')
  @UseGuards(JwtAuthGuard)
  portal(@Request() req: any) {
    return this.service.crearPortal(req.user.id);
  }

  @Get('mios')
  @UseGuards(JwtAuthGuard)
  mios(@Request() req: any) {
    return this.desistimiento.misPagos(req.user.id);
  }

  /** ⭐ Desistir de una compra (14 días). Quita el acceso de ese pago y avisa para devolver el dinero. */
  @Post(':id/desistir')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  desistir(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.desistimiento.desistir(req.user.id, id);
  }

  /** Avisos de Stripe. Sin token: se valida la firma con STRIPE_WEBHOOK_SECRET. */
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: any, @Headers('stripe-signature') firma: string) {
    const evento = this.service.verificarFirma(req.rawBody, firma);
    await this.service.procesarEvento(evento);
    return { recibido: true };
  }
}
