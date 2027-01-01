  import { Module } from '@nestjs/common';
  import { APP_GUARD } from '@nestjs/core';
  import { ConfigModule, ConfigService } from '@nestjs/config';
  import { TypeOrmModule } from '@nestjs/typeorm';
  import { ScheduleModule } from '@nestjs/schedule';
  import { ThrottlerModule } from '@nestjs/throttler';
import { LimiteGuard, esLogin } from './auth/limite.guard';
  import { OposicionModule } from './oposicion/oposicion.module';
  import { ConvocatoriaModule } from './convocatoria/convocatoria.module';
  import { LeyModule } from './ley/ley.module';
  import { IaModule } from './ia/ia.module';
  import { UsuarioModule } from './usuario/usuario.module';
  import { AuthModule } from './auth/auth.module';
  import { TestModule } from './test/test.module';
  import { TemaModule } from './tema/tema.module';
  import { NormativaModule } from './normativa/normativa.module';
  import { NotificacionModule } from './notificacion/notificacion.module';
  import { RetoModule } from './reto/reto.module';
  import { FlashcardModule } from './flashcard/flashcard.module';
  import { BoeModule } from './boe/boe.module';
  import { ConfiguracionModule } from './config/configuracion.module';
  import { ApunteOploraModule } from './apunte-oplora/apunte-oplora.module';
  import { ApunteUsuarioModule } from './apunte-usuario/apunte-usuario.module';
  import { SesionTemaModule } from './sesion-tema/sesion-tema.module';
  import { PreferenciaWidgetModule } from './preferencia-widget/preferencia-widget.module';
  import { PsicotecnicoModule } from './psicotecnico/psicotecnico.module';
  import { NoticiaModule } from './noticia/noticia.module';
  import { SoporteModule } from './soporte/soporte.module';
  import { LigaModule } from './liga/liga.module';
  import { InvitacionModule } from './invitacion/invitacion.module';
  import { TemarioPapelModule } from './temario-papel/temario-papel.module';
  import { InicioDueloModule } from './duelo/inicio-duelo.module';
  import { PagoModule } from './pago/pago.module';
  import { AvisoErrorModule } from './aviso-error/aviso-error.module';


@Module({
  imports: [
    BoeModule,
    ConfiguracionModule,
    PreferenciaWidgetModule,
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 300, // por persona y ruta (ver LimiteGuard)
      },
      // ⭐ Tope por conexión al entrar, aunque pruebe con muchas cuentas distintas (ver LimiteGuard)
      {
        name: 'entrada',
        ttl: 60000,
        limit: 40,
        getTracker: (req) => `ip:${req.ip}`,
        skipIf: (ctx) => !esLogin(ctx.switchToHttp().getRequest()),
      },
    ]),
    TypeOrmModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => {
        return {
      type: 'postgres',
      host: config.get('DB_HOST'),
      port: config.get<number>('DB_PORT'),
      username: config.get('DB_USERNAME'),
      password: config.get('DB_PASSWORD'),
      database: config.get('DB_NAME'),
      entities: [__dirname + '/**/*.entity{.ts,.js}'],
      // ⭐ Auditoría A11: preparado para migraciones. Mientras no se ponga DB_SYNCHRONIZE=false,
      // todo sigue igual que antes (synchronize encendido). Con DB_SYNCHRONIZE=false el esquema
      // solo cambia con migraciones; DB_MIGRATIONS_RUN=true las ejecuta al arrancar.
      migrations: [__dirname + '/migrations/*{.ts,.js}'],
      migrationsTableName: 'migraciones',
      synchronize: config.get('DB_SYNCHRONIZE') !== 'false',
      migrationsRun: config.get('DB_MIGRATIONS_RUN') === 'true',
    };
  },
}),
OposicionModule,
ConvocatoriaModule,
LeyModule,
IaModule,
UsuarioModule,
AuthModule,
TestModule,
TemaModule,
NormativaModule,
NotificacionModule,
RetoModule,
FlashcardModule,
ApunteOploraModule,
ApunteUsuarioModule,
SesionTemaModule,
PsicotecnicoModule,
NoticiaModule,
SoporteModule,
LigaModule,
InvitacionModule,
TemarioPapelModule,
InicioDueloModule,
PagoModule,
AvisoErrorModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: LimiteGuard,
    },
  ],
})
export class AppModule {}