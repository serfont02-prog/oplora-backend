import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';

const jwt = new JwtService({});

export const esLogin = (req: any) => req?.method === 'POST' && /\/auth\/login\/?$/.test(String(req?.path ?? ''));

/**
 * ⭐ Límite de peticiones por persona, no solo por conexión. Antes todos los que comparten wifi
 * (una academia, una biblioteca) o la red de un operador móvil gastaban el mismo cupo: con cinco
 * entrando a la vez, al sexto le salía «Demasiados intentos». Con sesión cuenta el usuario; al
 * entrar, la conexión y la cuenta que se intenta abrir; en lo demás, la conexión.
 */
@Injectable()
export class LimiteGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const token = /^Bearer (.+)$/.exec(String(req.headers?.authorization ?? ''))?.[1];
    if (token && !esLogin(req)) {
      try {
        const { sub } = await jwt.verifyAsync(token, { secret: process.env.JWT_SECRET });
        if (sub) return `u:${sub}`;
      } catch {
        // caducado o falso: cuenta la conexión
      }
    }
    if (esLogin(req)) return `${req.ip}|${String(req.body?.email ?? '').toLowerCase().trim().slice(0, 200)}`;
    return req.ip;
  }
}
