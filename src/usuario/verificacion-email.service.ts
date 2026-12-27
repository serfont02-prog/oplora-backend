import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { isEmail } from 'class-validator';
import * as crypto from 'crypto';
import { Usuario } from './usuario.entity';
import { enviarCorreo, plantillaCorreo, urlWeb } from '../common/helpers/correo.helper';

const HORAS_ENLACE = 48;
// En la base de datos solo se guarda el hash del token, como en la recuperación de contraseña.
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * ⭐ Verificación del email (dic 2026). La prueba gratuita se puede usar sin verificar; para pagar
 * hay que haber confirmado el email (ahí llegan las facturas y la recuperación de la contraseña).
 */
@Injectable()
export class VerificacionEmailService {
  constructor(@InjectRepository(Usuario) private readonly repo: Repository<Usuario>) {}

  /** Envía (o reenvía) el enlace. Solo vale el último. */
  async enviar(usuarioId: string): Promise<{ enviado: boolean; yaVerificado: boolean }> {
    const u = await this.repo.findOne({ where: { id: usuarioId } });
    if (!u) throw new NotFoundException('Usuario no encontrado');
    if (u.emailVerificado) return { enviado: false, yaVerificado: true };

    const token = crypto.randomBytes(32).toString('hex');
    await this.repo.update(u.id, {
      verificacionEmailToken: hashToken(token),
      verificacionEmailExpira: new Date(Date.now() + HORAS_ENLACE * 3600 * 1000),
    });
    const enviado = await enviarCorreo({
      para: u.email,
      asunto: 'Confirma tu email en OPLORA',
      html: plantillaCorreo({
        titulo: `Hola, ${u.nombre || ''}`.trim(),
        parrafos: ['Confirma que este es tu email. Lo usaremos para tus facturas y para que puedas recuperar tu contraseña.'],
        boton: { texto: 'Confirmar mi email', url: `${urlWeb()}/app/verificar-email?token=${token}` },
        pie: `El enlace caduca en ${HORAS_ENLACE} horas. Si no has creado una cuenta en OPLORA, ignora este correo.`,
      }),
    });
    return { enviado, yaVerificado: false };
  }

  /** Abrir dos veces el mismo enlace no da error (algunos correos lo abren solos para revisarlo). */
  async verificar(token: unknown): Promise<{ ok: true }> {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new BadRequestException('El enlace no es válido');
    const u = await this.repo.findOne({
      where: { verificacionEmailToken: hashToken(token) },
      select: { id: true, emailVerificado: true, verificacionEmailExpira: true },
    });
    if (!u) throw new BadRequestException('El enlace no es válido. Pide uno nuevo desde la app.');
    if (u.emailVerificado) return { ok: true };
    if (!u.verificacionEmailExpira || u.verificacionEmailExpira < new Date()) {
      throw new BadRequestException('El enlace ha caducado. Pide uno nuevo desde la app.');
    }
    await this.repo.update(u.id, { emailVerificado: true });
    return { ok: true };
  }

  /** Corregir un email mal escrito. Solo mientras no esté verificado. */
  async corregir(usuarioId: string, nuevo: unknown): Promise<{ enviado: boolean; email: string }> {
    const email = typeof nuevo === 'string' ? nuevo.trim().toLowerCase() : '';
    if (!isEmail(email) || email.length > 254) throw new BadRequestException('El email no es válido');
    const u = await this.repo.findOne({ where: { id: usuarioId } });
    if (!u) throw new NotFoundException('Usuario no encontrado');
    if (u.emailVerificado) throw new BadRequestException('Tu email ya está confirmado. Para cambiarlo, escribe a Soporte.');
    if (email !== u.email) {
      if (await this.repo.findOne({ where: { email } })) throw new ConflictException('Ya existe una cuenta con ese email');
      // Los enlaces enviados a la dirección anterior dejan de valer
      await this.repo.update(u.id, { email, verificacionEmailToken: null, resetPasswordToken: null, resetPasswordExpira: null });
    }
    const { enviado } = await this.enviar(usuarioId);
    return { enviado, email };
  }
}
