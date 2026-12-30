import { Controller, Get, Post, Patch, Delete, Param, Body, UseGuards, Request, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { TemaService } from './tema.service';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { FileInterceptor } from '@nestjs/platform-express';

@Controller('temas')
@UseGuards(JwtAuthGuard)
export class TemaController {
  constructor(private readonly service: TemaService) {}

  @Get('convocatoria/:convocatoriaId')
  // ⭐ Por defecto, solo los datos del tema (rápido). Con ?normativa=1, también los artículos
  // vinculados y su ley (lo usa el admin de temas).
  findByConvocatoria(@Param('convocatoriaId') convocatoriaId: string, @Query('normativa') normativa?: string) {
    return this.service.findByConvocatoria(convocatoriaId, normativa === '1');
  }

  @Get('oposicion/:oposicionId/progreso-completo')
getProgresoOposicion(
  @Param('oposicionId') oposicionId: string,
  @Query('convocatoriaId') convocatoriaId: string,
  @Request() req: any,
) {
  return this.service.getProgresoOposicion(req.user.id, oposicionId, convocatoriaId);
}

  @Get('oposicion/:oposicionId')
  findByOposicion(@Param('oposicionId') oposicionId: string) {
    return this.service.findByOposicion(oposicionId);
  }

  @Get('examenes/convocatoria/:convocatoriaId')
  getExamenesByConvocatoria(@Param('convocatoriaId') convocatoriaId: string) {
    return this.service.getExamenesByConvocatoria(convocatoriaId);
  }

    @Get('examenes/mi-convocatoria/:oposicionId')
  @UseGuards(JwtAuthGuard)
  getExamenesByOposicionUsuario(
    @Param('oposicionId') oposicionId: string,
    @Request() req: any,
  ) {
    return this.service.getExamenesByOposicionUsuario(req.user.id, oposicionId);
  }

  @Get(':id/normativa')
  getNormativa(@Param('id') id: string) {
    return this.service.getNormativa(id);
  }

  @Get('examenes/oposicion/:oposicionId')
  @UseGuards(JwtAuthGuard)
  getTodosExamenesOposicion(@Param('oposicionId') oposicionId: string) {
    return this.service.getTodosExamenesOposicion(oposicionId);
  }

  @Get('simulacro-oplora/:oposicionId/:ejercicioNumero')
@UseGuards(JwtAuthGuard)
generarSimulacroOplora(
  @Param('oposicionId') oposicionId: string,
  @Param('ejercicioNumero') ejercicioNumero: string,
  @Request() req: any,
) {
  return this.service.generarSimulacroOplora(req.user.id, oposicionId, Number(ejercicioNumero), req.user?.rol);
}

@Post('simulacro-oplora/:oposicionId/corregir')
@UseGuards(JwtAuthGuard)
corregirSimulacroGenerado(
  @Param('oposicionId') oposicionId: string,
  @Body('preguntaIds') preguntaIds: string[],
  @Body('respuestas') respuestas: any[],
  @Body('sesionId') sesionId: string,
  @Body('tiempoSegundos') tiempoSegundos: number,
  @Request() req: any,
) {
  return this.service.corregirSimulacroGenerado(req.user.id, oposicionId, preguntaIds, respuestas, sesionId, tiempoSegundos);
}

  @Get('examenes/:id/preguntas')
  getPreguntasDeExamen(@Param('id') id: string, @Request() req: any) {
    return this.service.getPreguntasDeExamen(id, req.user?.id, req.user?.rol);
  }

  @Get('convocatoria/:convocatoriaId/progreso-completo')
getProgresoCompletoConvocatoria(
  @Param('convocatoriaId') convocatoriaId: string,
  @Query('oposicionId') oposicionId: string,
  @Request() req: any,
) {
  return this.service.getProgresoCompletoConvocatoria(req.user.id, convocatoriaId, oposicionId);
}

    @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Get(':id/progreso-completo')
  getProgresoCompleto(
  @Param('id') temaId: string,
  @Query('oposicionId') oposicionId: string,
  @Request() req: any,
) {
  return this.service.getProgresoCompleto(req.user.id, temaId, oposicionId);
}

  @Post('examenes/convocatoria/:convocatoriaId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @UseInterceptors(FileInterceptor('archivo'))
  async crearExamen(
    @Param('convocatoriaId') convocatoriaId: string,
    @UploadedFile() archivo: Express.Multer.File,
    @Body('nombre') nombre: string,
    @Body('anyo') anyo: string,
    @Body('mes') mes: string,
    @Body('tipo') tipo: string,
    @Body('parte') parte: string,
  ) {
    return this.service.crearExamen({
      convocatoriaId,
      nombre,
      anyo: parseInt(anyo),
      mes,
      tipo,
      parte: parseInt(parte) || 1,
      archivo,
    });
  }

    @Post('examenes/:id/corregir')
  @UseGuards(JwtAuthGuard)
  corregirSimulacro(
    @Param('id') id: string,
    @Body('respuestas') respuestas: any[],
    @Body('tiempoSegundos') tiempoSegundos: number,
    @Request() req: any,
  ) {
    return this.service.corregirSimulacro(req.user.id, id, respuestas, req.user?.rol, tiempoSegundos);
  }

  @Delete('examenes/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  eliminarExamen(@Param('id') id: string) {
    return this.service.eliminarExamen(id);
  }

  @Get('examenes/:id')
  getExamenConPreguntas(@Param('id') id: string) {
    return this.service.getExamenConPreguntas(id);
  }


  @Post(':id/normativa')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  vincularNormativa(@Param('id') id: string, @Body() body: any) {
  return this.service.vincularNormativa(id, body);
  }

   @Post(':id/articulos')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  vincularArticulo(@Param('id') id: string, @Body('articuloId') articuloId: string) {
    return this.service.vincularArticulo(id, articuloId);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  create(@Body() body: any) {
    return this.service.create(body);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  update(@Param('id') id: string, @Body() body: any) {
    return this.service.update(id, body);
  }

    @Delete('normativa/:temaNormativaId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  desvincularNormativa(@Param('temaNormativaId') id: string) {
    return this.service.desvincularNormativa(id);
  }
  @Delete(':id/articulos/:articuloId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  desvincularArticulo(@Param('id') id: string, @Param('articuloId') articuloId: string) {
    return this.service.desvincularArticulo(id, articuloId);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}