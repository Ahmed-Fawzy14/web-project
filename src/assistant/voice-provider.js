/** Browser speech adapter. Only the returned transcript is sent to our API; audio is not stored. */
export function startBrowserSpeech({ locale, onResult, onError, onEnd }) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return null;
  const recognizer = new Recognition();
  recognizer.lang = locale;
  recognizer.interimResults = false;
  recognizer.maxAlternatives = 1;
  recognizer.onresult = (event) => {
    const result = event.results?.[0]?.[0];
    if (!result?.transcript || result.transcript.length > 1000) {
      onError('Speech was unclear or too long. Type your request instead.');
      return;
    }
    onResult(result.transcript, result.confidence);
  };
  recognizer.onerror = (event) => onError(event.error === 'not-allowed'
    ? 'Microphone permission was denied. Type your request instead.'
    : 'Speech recognition failed. Type your request instead.');
  recognizer.onend = onEnd;
  recognizer.start();
  return { abort: () => recognizer.abort() };
}
