import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

const recortar = ({ value }: { value: any }) => (typeof value === 'string' ? value.trim() : value);

export class CreateTicketDto {
  @Transform(recortar)
  @IsString()
  @IsNotEmpty({ message: 'Escribe un asunto' })
  @MaxLength(120, { message: 'El asunto es demasiado largo (máximo 120 caracteres)' })
  asunto: string;

  @Transform(recortar)
  @IsString()
  @IsNotEmpty({ message: 'Escribe tu mensaje' })
  @MaxLength(5000, { message: 'El mensaje es demasiado largo (máximo 5.000 caracteres)' })
  mensaje: string;
}

export class ResponderTicketDto {
  @IsString()
  @IsNotEmpty()
  respuesta: string;
}

export interface FiltrosTicketSoporte {
  estado?: 'abierto' | 'respondido' | 'cerrado';
}
