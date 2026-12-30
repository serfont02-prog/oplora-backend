import { BadRequestException } from '@nestjs/common';
import { registerDecorator } from 'class-validator';

// ⭐ bcrypt solo usa los primeros 72 BYTES: una «ñ» o una vocal con tilde ocupan 2, así que con
// muchas de ellas el final de la contraseña no contaba.
export const cabeEnBcrypt = (p: string) => Buffer.byteLength(p, 'utf8') <= 72;
const DEMASIADO_LARGA = 'La contraseña es demasiado larga (máximo 72 caracteres; las letras con tilde y la ñ cuentan doble)';

export function exigirPasswordValida(p: unknown): asserts p is string {
  if (typeof p !== 'string' || p.length < 8) throw new BadRequestException('La contraseña debe tener al menos 8 caracteres');
  if (!cabeEnBcrypt(p)) throw new BadRequestException(DEMASIADO_LARGA);
}

export function CabeEnBcrypt() {
  return (objeto: object, propiedad: string) =>
    registerDecorator({
      name: 'cabeEnBcrypt', target: objeto.constructor, propertyName: propiedad,
      options: { message: DEMASIADO_LARGA },
      validator: { validate: (v: any) => typeof v === 'string' && cabeEnBcrypt(v) },
    });
}
