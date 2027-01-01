import { Controller, Post, Get, Body, Param, UseGuards, Request } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt.guard';
import { LoginDto, RegistroDto } from './auth.dto';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('registro')
  registro(@Body() dto: RegistroDto) {
    return this.authService.registro(dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto.email, dto.password);
  }

  // ⭐ Cambiar la contraseña desde el Perfil. Devuelve un token nuevo: el anterior deja de valer.
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('cambiar-password')
  @UseGuards(JwtAuthGuard)
  cambiarPassword(@Request() req: any, @Body('actual') actual: string, @Body('nueva') nueva: string) {
    return this.authService.cambiarPassword(req.user.id, actual, nueva);
  }

  // ⭐ ¿Está libre este nick? (registro, paso 1)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('nick-libre/:nick')
  nickLibre(@Param('nick') nick: string) {
    return this.authService.nickLibre(nick);
  }

  @Get('perfil')
  @UseGuards(JwtAuthGuard)
  perfil(@Request() req: any) {
    return this.authService.perfil(req.user.id);
  }
}
