import { Logger } from '@nestjs/common';
import { Resend } from 'resend';

// ⭐ Envío de correos de OPLORA (verificación, contraseña, invitaciones y desistimiento).
// Variables: RESEND_API_KEY y MAIL_FROM (por ejemplo «OPLORA <hola@oplora.es>», con el dominio
// verificado en Resend). Con el remitente de pruebas los correos solo llegan al dueño de la cuenta.
const logger = new Logger('Correo');

export const escaparHtml = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/** Dirección de la web, sin barra final. */
export const urlWeb = () => (process.env.FRONTEND_URL || 'https://oplora.es').replace(/\/+$/, '');

/** Envía un correo. Nunca lanza: devuelve false (y lo apunta en los logs) si no ha salido. */
export async function enviarCorreo(datos: { para: string; asunto: string; html: string }): Promise<boolean> {
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    // Resend no lanza cuando rechaza un correo: lo devuelve en `error`
    const { error } = await resend.emails.send({
      from: process.env.MAIL_FROM || 'OPLORA <onboarding@resend.dev>',
      to: datos.para,
      subject: datos.asunto,
      html: datos.html,
    });
    if (error) {
      logger.error(`No se ha enviado «${datos.asunto}»: ${error.message}`);
      return false;
    }
    return true;
  } catch (e: any) {
    logger.error(`No se ha enviado «${datos.asunto}»: ${e?.message ?? e}`);
    return false;
  }
}

/** Plantilla común. Los párrafos van ya en HTML: quien llama escapa los datos del usuario. */
export function plantillaCorreo(d: { titulo: string; parrafos: string[]; boton?: { texto: string; url: string }; pie?: string }): string {
  const p = (t: string) => `<p style="color: #4b5563; font-size: 14px; line-height: 1.6; margin: 0 0 14px;">${t}</p>`;
  return `
    <div style="font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; background: #EAF0FF;">
      <div style="background: #ffffff; border-radius: 20px; padding: 28px 24px;">
        <div style="font-size: 20px; font-weight: 800; color: #0f172a; margin-bottom: 18px;">Oplora</div>
        <h2 style="color: #0f172a; font-size: 18px; margin: 0 0 8px;">${escaparHtml(d.titulo)}</h2>
        ${d.parrafos.map(p).join('')}
        ${d.boton ? `<a href="${d.boton.url}" style="display: inline-block; background: #0f172a; color: #ffffff; padding: 13px 24px; border-radius: 12px; text-decoration: none; font-weight: 700; font-size: 14px;">${escaparHtml(d.boton.texto)}</a>` : ''}
        ${d.pie ? `<p style="color: #6b7280; font-size: 12px; line-height: 1.6; margin: 20px 0 0;">${d.pie}</p>` : ''}
      </div>
    </div>`;
}
