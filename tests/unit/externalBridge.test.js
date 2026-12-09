const {
  isHttpsWebhookUrl,
  buildN8nPayload,
  externalBridgeWrite
} = require('../../src/services/externalBridge/contract');

describe('externalBridge contract', () => {
  it('acepta solo URLs https', () => {
    expect(isHttpsWebhookUrl('https://n8n.example/webhook/abc')).toBe(true);
    expect(isHttpsWebhookUrl('http://n8n.example/webhook/abc')).toBe(false);
    expect(isHttpsWebhookUrl('')).toBe(false);
    expect(isHttpsWebhookUrl('no-es-url')).toBe(false);
  });

  it('arma el cuerpo hacia n8n sin recortar el 521', () => {
    expect(buildN8nPayload({
      id: 'wamid.1',
      from: '5216181556489',
      phoneNumberId: '555',
      body: 'hola',
      pushName: 'Ana',
      timestamp: '1733760000'
    })).toEqual({
      messageId: 'wamid.1',
      from: '5216181556489',
      phoneNumberId: '555',
      text: 'hola',
      pushName: 'Ana',
      timestamp: '1733760000'
    });
  });

  it('exige URL https cuando el switch viene encendido', () => {
    expect(externalBridgeWrite({ externalBridge: true }).ok).toBe(false);
    expect(externalBridgeWrite({
      externalBridge: true,
      externalWebhookUrl: 'http://n8n.example/hook'
    }).ok).toBe(false);
    const ok = externalBridgeWrite({
      name: 'Saru',
      externalBridge: true,
      externalWebhookUrl: ' https://n8n.example/hook '
    });
    expect(ok).toEqual({
      ok: true,
      body: {
        name: 'Saru',
        externalBridge: true,
        externalWebhookUrl: 'https://n8n.example/hook'
      }
    });
  });

  it('con el switch apagado no incluye la URL si el body no la trae', () => {
    expect(externalBridgeWrite({ name: 'Saru', externalBridge: false })).toEqual({
      ok: true,
      body: { name: 'Saru', externalBridge: false }
    });
  });

  it('un body sin campos del puente se devuelve igual', () => {
    expect(externalBridgeWrite({ name: 'Saru' })).toEqual({
      ok: true,
      body: { name: 'Saru' }
    });
  });
});