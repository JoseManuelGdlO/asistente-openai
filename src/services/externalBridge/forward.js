async function forwardToN8n({ url, payload, fetchImpl = fetch, timeoutMs = 8000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`n8n respondió ${response.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { forwardToN8n };
