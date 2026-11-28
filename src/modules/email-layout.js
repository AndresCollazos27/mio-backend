// Paleta y logotipo de MÍO (Frontend-Mio/CLAUDE.md). Las tablas y el CSS en línea
// mantienen la lectura de la tarjeta en clientes de correo como Outlook.
export const EMAIL_LOGO_CID = 'marca-mio@mio.local';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESC[char]);
const FONT = 'Montserrat,Arial,sans-serif';
const COLORS = { bronze: '#4A3B32', taupe: '#8C7A6B', ivory: '#FDFBF7', ink: '#222222' };

export const locationName = (contact = {}) => [contact.sede, contact.address, contact.city].filter(Boolean).join(' · ') || 'MÍO';

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

export function emailHtml({ title, text, values = {}, appointment, contact = {} }) {
  const paragraphs = String(text ?? '').split(/\n\s*\n/).map((paragraph) =>
    `<p style="margin:0 0 16px">${esc(paragraph).replace(/\r?\n/g, '<br>')}</p>`).join('');
  const fields = [
    ['Servicio', values.servicio], ['Especialista', values.especialista],
    ['Fecha', values.fecha], ['Hora', values.hora], ['Código', values.codigo],
  ];
  const details = fields.filter(([, value]) => value).map(([label, value]) =>
    `<tr><th scope="row" align="left" style="padding:7px 12px 7px 0;color:${COLORS.bronze};font-weight:600">${label}</th><td style="padding:7px 0">${esc(value)}</td></tr>`).join('');
  const map = httpUrl(contact.mapUrl);
  return `<!doctype html>
<html lang="es-CO"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:${COLORS.ivory};color:${COLORS.ink};font-family:${FONT}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${COLORS.ivory}">
  <tr><td align="center" style="padding:24px 12px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border-top:4px solid ${COLORS.bronze}">
      <tr><td style="padding:28px 24px 0"><img src="cid:${EMAIL_LOGO_CID}" width="112" alt="MÍO" style="display:block;width:112px;height:auto;border:0"></td></tr>
      <tr><td style="padding:18px 24px 28px;line-height:1.55">
        <h1 style="margin:0 0 17px;color:${COLORS.bronze};font:normal 30px Georgia,serif">${esc(title)}</h1>
        ${paragraphs}
        ${appointment ? `<table width="100%" cellspacing="0" cellpadding="0" aria-label="Datos de la cita" style="background:${COLORS.ivory};padding:12px 16px;font-size:14px">${details}</table>` : ''}
      </td></tr>
      <tr><td style="padding:18px 24px;border-top:1px solid ${COLORS.taupe};color:${COLORS.bronze};font-size:13px;line-height:1.5">
        <strong>MÍO</strong><br>${esc(locationName(contact))}
        ${map ? `<br><a href="${esc(map)}" style="color:${COLORS.bronze}">Cómo llegar</a>` : ''}
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}
