import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AvisoError } from './aviso-error.entity';
import { AvisoErrorController } from './aviso-error.controller';
import { AvisoErrorService } from './aviso-error.service';

@Module({
  imports: [TypeOrmModule.forFeature([AvisoError])],
  controllers: [AvisoErrorController],
  providers: [AvisoErrorService],
})
export class AvisoErrorModule {}
