import { Body, Controller, Get, Param, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AvisoErrorService } from './aviso-error.service';

@Controller('avisos-error')
@UseGuards(JwtAuthGuard)
export class AvisoErrorController {
  constructor(private readonly service: AvisoErrorService) {}

  // Body: { tipo: 'pregunta' | 'flashcard', id, motivo, comentario? }
  @Post()
  crear(@Request() req: any, @Body() body: any) {
    return this.service.crear(req.user.id, body);
  }

  @Get('admin/total')
  @UseGuards(RolesGuard)
  @Roles('admin')
  contar() {
    return this.service.contarPendientes();
  }

  @Get('admin')
  @UseGuards(RolesGuard)
  @Roles('admin')
  listar(@Query('estado') estado?: string) {
    return this.service.listar(estado);
  }

  @Patch('admin/:tipo/:id')
  @UseGuards(RolesGuard)
  @Roles('admin')
  resolver(@Param('tipo') tipo: string, @Param('id') id: string, @Body('estado') estado: string) {
    return this.service.resolver(tipo, id, estado);
  }
}
