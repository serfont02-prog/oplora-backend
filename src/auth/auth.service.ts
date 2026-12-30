import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsuarioService } from '../usuario/usuario.service';
import { VerificacionEmailService } from '../usuario/verificacion-email.service';
import { PasswordResetService } from '../usuario/password-reset.service';
import * as bcrypt from 'bcrypt';
import { VERSION_CONDICIONES } from '../common/legal';

// ⭐ Hash de relleno: si la cuenta no existe se compara igualmente contra él, para que la respuesta
// tarde lo mismo y no se pueda averiguar qué emails o nicks están registrados midiendo el tiempo.
const HASH_RELLENO = bcrypt.hashSync('oplora-cuenta-inexistente', 10);

@Injectable()
export class AuthService {
  constructor(
    private readonly usuarioService: UsuarioService,
    private readonly jwtService: JwtService,
    private readonly verificacionEmail: VerificacionEmailService,
    private readonly passwordReset: PasswordResetService,
  ) {}

  async registro(datos: {
    email: string;
    nombre: string;
    apellidos?: string;
    nick?: string;
    password: string;
    notificacionesListas?: boolean;
    aceptaCondiciones?: boolean;
  }) {
    // ⭐ Se guarda cuándo y qué versión de las condiciones y la privacidad aceptó (el DTO ya exige
    // que aceptaCondiciones sea true)
    const { aceptaCondiciones, ...resto } = datos;
    const usuario = await this.usuarioService.crear({
      ...resto,
      condicionesAceptadasEn: aceptaCondiciones ? new Date() : undefined,
      versionCondiciones: aceptaCondiciones ? VERSION_CONDICIONES : undefined,
    });
    // ⭐ Enlace para confirmar el email. No se espera: si el correo falla, la cuenta queda creada igual
    // y puede pedir otro desde la app.
    this.verificacionEmail.enviar(usuario.id).catch((e) => console.error('Verificación de email:', e?.message ?? e));
    const token = this.generarToken(usuario);
    return { usuario: this.sanitizar(usuario), token };
  }

  async login(emailONick: string, password: string): Promise<{ usuario: any; token: string }> {
    const credencialesInvalidas = 'Email, nick o contraseña incorrectos';

    // Buscar por email o nick (normalizado, igual que al crear el usuario)
    const valorNormalizado = emailONick?.toLowerCase().trim();
    let usuario = await this.usuarioService.findByEmail(valorNormalizado);
    if (!usuario) {
      usuario = await this.usuarioService.findByNick(valorNormalizado);
    }

    // ⭐ Se compara siempre (aunque no exista la cuenta) y no se escribe el email en los logs.
    const valido = await bcrypt.compare(String(password ?? ''), usuario?.password || HASH_RELLENO);
    if (!usuario || !valido) {
      console.warn(`Login fallido${usuario ? ` (cuenta ${usuario.id})` : ' (cuenta inexistente)'}`);
      throw new UnauthorizedException(credencialesInvalidas);
    }

    // ⭐ Antes un usuario desactivado podía seguir iniciando sesión
    if (usuario.activo === false) {
      throw new UnauthorizedException('Tu cuenta está desactivada. Escríbenos a soporte si crees que es un error.');
    }

    const token = this.generarToken(usuario);

    return {
      usuario: this.sanitizar(usuario),
      token,
    };
  }

  async perfil(id: string) {
    const usuario = await this.usuarioService.findById(id);
    if (!usuario) throw new UnauthorizedException();
    return this.sanitizar(usuario);
  }

  async cambiarPassword(id: string, actual: string, nueva: string): Promise<{ token: string }> {
    await this.passwordReset.cambiarPassword(id, actual, nueva);
    const usuario = await this.usuarioService.findById(id);
    if (!usuario) throw new UnauthorizedException();
    return { token: this.generarToken(usuario) };
  }

  async nickLibre(nick: string): Promise<{ libre: boolean }> {
    const n = String(nick ?? '').toLowerCase().trim();
    if (!/^[a-z0-9_]{3,10}$/.test(n)) return { libre: false };
    return { libre: !(await this.usuarioService.findByNick(n)) };
  }

  private generarToken(usuario: any) {
    return this.jwtService.sign({
      sub: usuario.id,
      email: usuario.email,
      rol: usuario.rol,
    });
  }

  private sanitizar(usuario: any) {
  return {
    id: usuario.id,
    email: usuario.email,
    nombre: usuario.nombre,
    apellidos: usuario.apellidos,
    nick: usuario.nick,
    rol: usuario.rol,
    puntos: usuario.puntos,
    estado: usuario.estado,
    onboardingGeneralCompletado: usuario.onboardingGeneralCompletado,
  };
}
}
