import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Usuario } from './usuario.entity';
import { exigirPasswordValida } from '../common/helpers/password.helper';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { invalidarCacheUsuario } from '../auth/jwt.strategy';
import { enviarCorreo, plantillaCorreo, urlWeb } from '../common/helpers/correo.helper';

// ⭐ En BD solo se guarda el hash del token: si alguien llegara a leer la columna,
// no podría usarla para cambiar la contraseña.
const hashToken = (token: string) => crypto.createHash('sha256').update(token ?? '').digest('hex');

@Injectable()
export class PasswordResetService {
  constructor(
    @InjectRepository(Usuario)
    private readonly repo: Repository<Usuario>,
  ) {}

  // ⭐ Responde al momento y hace el trabajo después: así tarda lo mismo exista o no la cuenta
  // (antes, si existía, la respuesta esperaba al envío del correo y eso delataba el email).
  async solicitarReset(email: string): Promise<void> {
    this.procesarReset(email).catch((e) => console.error('Error en la recuperación de contraseña:', e?.message ?? e));
  }

  private async procesarReset(email: string): Promise<void> {
    const emailNormalizado = typeof email === 'string' ? email.toLowerCase().trim() : '';
    if (!emailNormalizado) return;
    const usuario = await this.repo.findOne({ where: { email: emailNormalizado } });

    // Por seguridad, no revelamos si el email existe o no
    if (!usuario) return;
    // ⭐ Una cuenta desactivada no puede recuperar la contraseña para volver a entrar
    if (usuario.activo === false) return;

    const token = crypto.randomBytes(32).toString('hex');
    const expira = new Date();
    expira.setMinutes(expira.getMinutes() + 30);

    // Invalidar cualquier token de reset anterior (no usado y no expirado) antes de crear el nuevo,
    // así solo el último enlace enviado por email es válido.
    await this.repo.update(usuario.id, {
      resetPasswordToken: hashToken(token),
      resetPasswordExpira: expira,
    });

    // Si el envío falla no se lanza el error al cliente (eso revelaría que el email existe).
    await enviarCorreo({
      para: usuario.email,
      asunto: 'Recupera tu contraseña de OPLORA',
      html: plantillaCorreo({
        titulo: `Hola, ${usuario.nombre || ''}`.trim(),
        parrafos: ['Hemos recibido una solicitud para cambiar la contraseña de tu cuenta. El enlace caduca en 30 minutos y solo se puede usar una vez.'],
        boton: { texto: 'Crear contraseña nueva', url: `${urlWeb()}/app/resetear-password?token=${token}` },
        pie: 'Si no has sido tú, ignora este correo: tu contraseña no cambiará.',
      }),
    });
  }

  async validarToken(token: string): Promise<boolean> {
    if (!token) return false;
    const usuario = await this.repo.findOne({
      where: { resetPasswordToken: hashToken(token) },
      select: { id: true, resetPasswordExpira: true },
    });
    if (!usuario || !usuario.resetPasswordExpira) return false;
    return new Date() < new Date(usuario.resetPasswordExpira);
  }

  /** ⭐ Cambiar la contraseña desde el Perfil: pide la actual y cierra las demás sesiones. */
  async cambiarPassword(usuarioId: string, actual: string, nueva: string): Promise<void> {
    exigirPasswordValida(nueva);
    const usuario = await this.repo.findOne({ where: { id: usuarioId }, select: { id: true, password: true } });
    if (!usuario) throw new NotFoundException('Usuario no encontrado');
    // 400 y no 401: un 401 hace que la app cierre la sesión
    if (typeof actual !== 'string' || !(await bcrypt.compare(actual, usuario.password))) {
      throw new BadRequestException('La contraseña actual no es correcta');
    }
    if (actual === nueva) throw new BadRequestException('La contraseña nueva tiene que ser distinta de la actual');
    await this.repo.update(usuarioId, {
      password: await bcrypt.hash(nueva, 10),
      resetPasswordToken: null,
      resetPasswordExpira: null,
      passwordCambiadaEn: new Date(),
    });
    invalidarCacheUsuario(usuarioId);
  }

  async resetearPassword(token: string, nuevaPassword: string): Promise<void> {
    if (!token) throw new BadRequestException('Token inválido');
    exigirPasswordValida(nuevaPassword);
    const usuario = await this.repo.findOne({
      where: { resetPasswordToken: hashToken(token) },
      select: { id: true, resetPasswordExpira: true },
    });
    if (!usuario) throw new BadRequestException('Token inválido');
    if (!usuario.resetPasswordExpira || new Date() > new Date(usuario.resetPasswordExpira)) {
      throw new BadRequestException('El enlace ha caducado, solicita uno nuevo');
    }

    const passwordHasheada = await bcrypt.hash(nuevaPassword, 10);

    await this.repo.update(usuario.id, {
      password: passwordHasheada,
      resetPasswordToken: null,
      resetPasswordExpira: null,
      emailVerificado: true, // ⭐ el enlace le ha llegado: el email es suyo
      passwordCambiadaEn: new Date(), // ⭐ cierra todas las sesiones abiertas con la contraseña anterior
    });
    invalidarCacheUsuario(usuario.id);
  }
}