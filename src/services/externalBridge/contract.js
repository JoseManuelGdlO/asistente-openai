const PLAYGROUND_MESSAGE_PREFIX = 'wamid.playground.';

function isPlaygroundMessageId(value) {
  return String(value || '').startsWith(PLAYGROUND_MESSAGE_PREFIX);
}

function isHttpsWebhookUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:';
  } catch (error) {
    return false;
  }
}

function buildN8nPayload(message) {
  const source = message || {};
  return {
    messageId: String(source.id || ''),
    from: String(source.from || ''),
    phoneNumberId: String(source.phoneNumberId || ''),
    text: String(source.body || ''),
    pushName: String(source.pushName || ''),
    timestamp: String(source.timestamp || '')
  };
}

function externalBridgeWrite(body) {
  const source = body && typeof body === 'object' ? body : {};
  const hasFlag = Object.prototype.hasOwnProperty.call(source, 'externalBridge');
  const hasUrl = Object.prototype.hasOwnProperty.call(source, 'externalWebhookUrl');
  if (!hasFlag && !hasUrl) return { ok: true, body: source };

  const next = { ...source };
  if (next.externalBridge === true) {
    const url = String(next.externalWebhookUrl || '').trim();
    if (!isHttpsWebhookUrl(url)) {
      return { ok: false, error: 'La respuesta externa requiere una URL https' };
    }
    next.externalBridge = true;
    next.externalWebhookUrl = url;
    return { ok: true, body: next };
  }

  if (hasFlag) next.externalBridge = false;
  if (!hasUrl) {
    delete next.externalWebhookUrl;
  } else {
    const url = String(next.externalWebhookUrl || '').trim();
    if (!url) {
      delete next.externalWebhookUrl;
    } else if (!isHttpsWebhookUrl(url)) {
      return { ok: false, error: 'La URL del webhook debe ser https' };
    } else {
      next.externalWebhookUrl = url;
    }
  }
  return { ok: true, body: next };
}

module.exports = {
  PLAYGROUND_MESSAGE_PREFIX,
  isPlaygroundMessageId,
  isHttpsWebhookUrl,
  buildN8nPayload,
  externalBridgeWrite
};
