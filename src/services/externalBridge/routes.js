const requireBridgeAuth = require('../../middleware/requireBridgeAuth');

async function loadExternalClient(firebaseService, phoneNumberId) {
  const id = String(phoneNumberId || '').trim();
  if (!id || !firebaseService?.getClientByMetaPhoneNumberId) return null;
  const client = await firebaseService.getClientByMetaPhoneNumberId(id);
  if (!client || client.externalBridge !== true) return null;
  if (!client.META_PHONE_NUMBER_ID || !client.META_ACCESS_TOKEN) return null;
  return client;
}

function mountExternalBridgeRoutes(app, deps) {
  const firebaseService = deps.firebaseService;
  const metaWhatsappManager = deps.metaWhatsappManager;
  const typingRefresh = deps.typingRefresh;

  app.post('/api/whatsapp/typing', requireBridgeAuth, async (req, res) => {
    const phoneNumberId = String(req.body?.phoneNumberId || '').trim();
    const messageId = String(req.body?.messageId || '').trim();
    if (!phoneNumberId || !messageId) {
      return res.status(400).json({ ok: false, error: 'phoneNumberId y messageId son requeridos' });
    }
    try {
      const client = await loadExternalClient(firebaseService, phoneNumberId);
      if (!client) return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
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
    if (!phoneNumberId || !to || !Object.prototype.hasOwnProperty.call(req.body || {}, 'text')) {
      return res.status(400).json({ ok: false, error: 'phoneNumberId, to y text son requeridos' });
    }
    const text = String(req.body.text || '');
    try {
      const client = await loadExternalClient(firebaseService, phoneNumberId);
      if (!client) return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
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
