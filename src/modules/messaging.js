import { fileURLToPath } from 'node:url';
import { EMAIL_LOGO_CID } from './email-layout.js';
import { createSmtpTransport } from './mail.js';

const logo = fileURLToPath(new URL('../assets/mio-wordmark-bronce.png', import.meta.url));

function simulate(channel, log) {
  return {
    kind: 'simulado',
    async send() {
      // El historial de avisos tiene los detalles. El log evita contactos y datos de citas.
      log?.info({ channel }, 'Aviso simulado');
      return { simulated: true, ref: null };
    },
  };
}

function createEmail(config, log) {
  const transport = createSmtpTransport(config);
  if (!transport) return simulate('email', log);
  return {
    kind: 'smtp',
    async send({ to, subject, text, html, messageId }) {
      const info = await transport.sendMail({
        from: config.MAIL_FROM, to, subject, text, html, messageId,
        attachments: html ? [{ filename: 'MIO.png', path: logo, cid: EMAIL_LOGO_CID }] : undefined,
      });
      return { simulated: false, ref: info.messageId || null };
    },
    close: () => transport.close(),
  };
}

function createWhatsApp(config, log, fetchImpl) {
  const { WHATSAPP_TOKEN: token, WHATSAPP_PHONE_NUMBER_ID: numberId, WHATSAPP_API_VERSION: version = 'v23.0', WHATSAPP_LANG: lang = 'es' } = config;
  if (!token || !numberId) return simulate('whatsapp', log);
  const url = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(numberId)}/messages`;
  return {
    kind: 'meta',
    async send({ to, template, params = [] }) {
      const parameters = params.map((value) => ({
        type: 'text', text: String(value ?? '').replace(/\s+/g, ' ').trim(),
      }));
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to, type: 'template',
          template: {
            name: template, language: { code: lang },
            ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}),
          },
        }),
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const metaCode = Number.isInteger(data?.error?.code) ? `_${data.error.code}` : '';
        throw Object.assign(new Error('WhatsApp rechazó el aviso.'), { code: `META_${res.status}${metaCode}` });
      }
      return { simulated: false, ref: data?.messages?.[0]?.id || null };
    },
  };
}

export function createMessaging(config, log, { fetchImpl = fetch } = {}) {
  const email = createEmail(config, log);
  const whatsapp = createWhatsApp(config, log, fetchImpl);
  return { email, whatsapp, status: () => ({ email: email.kind, whatsapp: whatsapp.kind }), close: () => email.close?.() };
}
