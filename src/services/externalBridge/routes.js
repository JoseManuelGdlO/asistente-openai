const requireBridgeAuth = require('../../middleware/requireBridgeAuth');
const { isPlaygroundMessageId } = require('./contract');

function bridgeBodySummary(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const text = Object.prototype.hasOwnProperty.call(body, 'text') ? String(body.text ?? '') : null;
  return {
    phoneNumberId: String(body.phoneNumberId || '').trim(),
    to: String(body.to || '').trim(),
    messageId: String(body.messageId || '').trim(),
    textLength: text == null ? null : text.length,
    textPreview: text == null ? null : text.slice(0, 160),
    bodyKeys: Object.keys(body)
  };
}

function logBridgeMiss(route, req, resolved) {
  const detail = { ...resolved };
  delete detail.client;
  console.error('puente WhatsApp 404', { route, ...bridgeBodySummary(req), ...detail });
}

async function resolveExternalClient(firebaseService, phoneNumberId) {
  const id = String(phoneNumberId || '').trim();
  if (!id) return { client: null, reason: 'phoneNumberId vacío' };
  if (!firebaseService?.getClientByMetaPhoneNumberId) {
    return { client: null, reason: 'firebaseService sin getClientByMetaPhoneNumberId' };
  }
  const client = await firebaseService.getClientByMetaPhoneNumberId(id);
  if (!client) {
    return {
      client: null,
      reason: 'ningún cliente con status active y ese META_PHONE_NUMBER_ID'
    };
  }
  if (client.externalBridge !== true) {
    return {
      client: null,
      reason: 'cliente encontrado pero externalBridge no es true',
      clientId: client.id,
      externalBridge: client.externalBridge === true
    };
  }
  if (!client.META_PHONE_NUMBER_ID || !client.META_ACCESS_TOKEN) {
    return {
      client: null,
      reason: 'cliente sin META_PHONE_NUMBER_ID o sin META_ACCESS_TOKEN',
      clientId: client.id,
      hasPhoneNumberId: Boolean(client.META_PHONE_NUMBER_ID),
      hasAccessToken: Boolean(client.META_ACCESS_TOKEN)
    };
  }
  return { client, reason: null, clientId: client.id };
}

function mountExternalBridgeRoutes(app, deps) {
  const firebaseService = deps.firebaseService;
  const metaWhatsappManager = deps.metaWhatsappManager;
  const typingRefresh = deps.typingRefresh;
  const playgroundBridge = deps.playgroundBridge;

  app.post('/api/whatsapp/typing', requireBridgeAuth, async (req, res) => {
    const phoneNumberId = String(req.body?.phoneNumberId || '').trim();
    const messageId = String(req.body?.messageId || '').trim();
    console.error('puente WhatsApp petición', { route: 'typing', ...bridgeBodySummary(req) });
    if (!phoneNumberId || !messageId) {
      console.error('puente WhatsApp 400', { route: 'typing', ...bridgeBodySummary(req) });
      return res.status(400).json({ ok: false, error: 'phoneNumberId y messageId son requeridos' });
    }
    if (isPlaygroundMessageId(messageId)) {
      return res.json({ ok: true });
    }
    try {
      const resolved = await resolveExternalClient(firebaseService, phoneNumberId);
      if (!resolved.client) {
        logBridgeMiss('typing', req, resolved);
        return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
      }
      const client = resolved.client;
      await metaWhatsappManager.showTyping(messageId, client);
      return res.json({ ok: true });
    } catch (error) {
      console.error('Error mostrando typing del puente:', error.message);
      return res.status(502).json({ ok: false, error: 'No se pudo mostrar escribiendo en WhatsApp' });
    }
  });

  app.post('/api/whatsapp/send', requireBridgeAuth, async (req, res) => {
    const phoneNumberId = String(req.body?.phoneNumberId || '').trim();
    const to = String(req.body?.to || '').trim();
    console.error('puente WhatsApp petición', { route: 'send', ...bridgeBodySummary(req) });
    if (!phoneNumberId || !to || !Object.prototype.hasOwnProperty.call(req.body || {}, 'text')) {
      console.error('puente WhatsApp 400', { route: 'send', ...bridgeBodySummary(req) });
      return res.status(400).json({ ok: false, error: 'phoneNumberId, to y text son requeridos' });
    }
    const text = String(req.body.text || '');
    const messageId = String(req.body?.messageId || '').trim();
    try {
      if (isPlaygroundMessageId(messageId)) {
        if (!playgroundBridge?.acceptPlaygroundReply) {
          return res.status(404).json({ ok: false, error: 'Prueba de playground no encontrada' });
        }
        const outcome = await playgroundBridge.acceptPlaygroundReply({ messageId, phoneNumberId, text });
        if (!outcome.found) {
          return res.status(404).json({ ok: false, error: 'Prueba de playground no encontrada' });
        }
        if (typingRefresh) typingRefresh.stopPhone(phoneNumberId);
        if (!outcome.sent) return res.json({ ok: true, sent: false });
        return res.json({ ok: true, sent: true, playground: true });
      }
      const resolved = await resolveExternalClient(firebaseService, phoneNumberId);
      if (!resolved.client) {
        logBridgeMiss('send', req, resolved);
        return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
      }
      const client = resolved.client;
      if (typingRefresh) typingRefresh.stopPhone(phoneNumberId);
      if (!text.trim()) return res.json({ ok: true, sent: false });
      await metaWhatsappManager.sendMessage(to, text, client);
      return res.json({ ok: true, sent: true });
    } catch (error) {
      console.error('Error enviando mensaje del puente:', error.message);
      return res.status(502).json({ ok: false, error: 'No se pudo enviar el mensaje de WhatsApp' });
    }
  });
}

module.exports = { mountExternalBridgeRoutes };
