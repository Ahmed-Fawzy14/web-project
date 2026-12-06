/** Optional, bounded policy-answer adapter. It never receives identity files or payment data. */
export function createSupportAI({ apiKey, model, fetchImpl = fetch } = {}) {
  const available = Boolean(apiKey && model);
  return {
    available,
    async answer({ question, order }) {
      if (!available) return null;
      const response = await fetchImpl('https://api.openai.com/v1/responses', {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, store: false, max_output_tokens: 220,
          instructions: `You answer OtlobAUC campus food-order support questions in English or Egyptian Arabic.
Only use these approved policies: food orders enter the outlet queue after payment; edits and food cancellation
are allowed only while queued with at least three orders ahead; delivery fees are agreed with a courier;
the courier receives 95% of the fee and the platform keeps 5%; QR confirmation is required for handoffs;
refund exceptions and disputes need human review. Never claim to have changed an order, payment, or account.
If the policy or answer is unknown, direct the customer to a human agent. Keep the answer under 100 words.`,
          input: `Question: ${question}\nAuthorized order context: ${order
            ? `status=${order.status}, totalPiastres=${order.total}, ordersAhead=${order.ordersAhead}`
            : 'none'}` }),
      });
      if (!response.ok) throw new Error('SUPPORT_AI_UNAVAILABLE');
      const data = await response.json();
      const answer = data.output?.flatMap((item) => item.content ?? [])
        .filter((part) => part.type === 'output_text').map((part) => part.text).join(' ').trim();
      if (!answer || answer.length > 2000) throw new Error('SUPPORT_AI_INVALID_RESPONSE');
      return answer;
    },
  };
}
