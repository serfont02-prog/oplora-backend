import { ArgumentsHost, Catch, ExceptionFilter, Logger } from '@nestjs/common';
import { QueryFailedError, UpdateValuesMissingError } from 'typeorm';

/**
 * ⭐ Datos mal formados que llegan hasta la base de datos (un id que no es un UUID, un número
 * enorme, un texto con caracteres nulos, algo que apunta a una fila que no existe…): son errores de
 * la petición, no del servidor. Antes cada uno daba un 500 y tapaba en los registros los fallos de verdad.
 */
const DE_LA_PETICION = /^(22|23502|23503|23514)/; // 22xxx: datos no válidos

@Catch(QueryFailedError, UpdateValuesMissingError)
export class ErroresBdFilter implements ExceptionFilter {
  private readonly logger = new Logger('ErroresBd');

  catch(e: QueryFailedError & { code?: string; driverError?: any }, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const req = host.switchToHttp().getRequest();
    const codigo = String(e.driverError?.code ?? e.code ?? '');
    const texto = `${req?.method} ${req?.route?.path ?? req?.path} · ${codigo} ${e.message}`;
    if (res.headersSent) return;
    if (e instanceof UpdateValuesMissingError) {
      res.status(400).json({ statusCode: 400, message: 'No hay nada que cambiar' });
    } else if (codigo === '23505') {
      this.logger.warn(texto);
      res.status(409).json({ statusCode: 409, message: 'Eso ya existe o se está guardando. Vuelve a intentarlo.' });
    } else if (DE_LA_PETICION.test(codigo)) {
      this.logger.warn(texto);
      res.status(400).json({ statusCode: 400, message: 'Datos no válidos' });
    } else {
      this.logger.error(texto, e.stack);
      res.status(500).json({ statusCode: 500, message: 'Internal server error' });
    }
  }
}
