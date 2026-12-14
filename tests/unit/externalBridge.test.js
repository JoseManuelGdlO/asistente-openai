const {
  isHttpsWebhookUrl,
  buildN8nPayload,
  externalBridgeWrite,
  isPlaygroundMessageId,
  PLAYGROUND_MESSAGE_PREFIX
} = require('../../src/services/externalBridge/contract');
const { forwardToN8n } = require('../../src/services/externalBridge/forward');
const TypingRefresh = require('../../src/services/externalBridge/typingRefresh');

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

  it('con el switch apagado omite la URL si solo trae espacios', () => {
    expect(externalBridgeWrite({ externalBridge: false, externalWebhookUrl: '   ' })).toEqual({
      ok: true,
      body: { externalBridge: false }
    });
  });

  it('un body sin campos del puente se devuelve igual', () => {
    expect(externalBridgeWrite({ name: 'Saru' })).toEqual({
      ok: true,
      body: { name: 'Saru' }
    });
  });

  it('reconoce solo el messageId de la prueba del panel', () => {
    expect(PLAYGROUND_MESSAGE_PREFIX).toBe('wamid.playground.');
    expect(isPlaygroundMessageId('wamid.playground.abc')).toBe(true);
    expect(isPlaygroundMessageId('wamid.playground.')).toBe(true);
    expect(isPlaygroundMessageId('wamid.ABC')).toBe(false);
    expect(isPlaygroundMessageId('WAMID.playground.abc')).toBe(false);
    expect(isPlaygroundMessageId('')).toBe(false);
  });
});

describe('forwardToN8n', () => {
  it('hace POST JSON y termina cuando n8n responde 2xx', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    await forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://n8n.example/hook', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ text: 'hola' })
    }));
  });

  it('lanza si n8n no acepta', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl
    })).rejects.toThrow('n8n respondió 500');
  });

  it('aborta al vencer el tiempo', async () => {
    const fetchImpl = jest.fn((url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));
    await expect(forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl,
      timeoutMs: 20
    })).rejects.toThrow('aborted');
  });
});

describe('TypingRefresh', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('muestra typing al empezar, lo renueva a los 20s y lo corta a los 90s', () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockResolvedValue({ ok: true });
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    expect(showTyping).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(70000);
    expect(showTyping).toHaveBeenCalledTimes(5);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(5);
  });

  it('stopPhone corta el renovador de ese número', () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockResolvedValue({ ok: true });
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    expect(refresh.stopPhone('555')).toBe(true);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(1);
  });

  it('un fallo de showTyping no rompe el renovador', async () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockRejectedValue(new Error('meta down'));
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    await Promise.resolve();
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(2);
  });
});
