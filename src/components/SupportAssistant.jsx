import { useEffect, useRef, useState } from 'react';
import { Bot, Mic, Send, UserRound } from 'lucide-react';
import { Link } from 'react-router-dom';
import { interpret } from '../assistant/interpret';
import { startBrowserSpeech } from '../assistant/voice-provider';
import { money, orderNumber } from '../domain/format';
import * as api from '../store/api';
import { backendEnabled } from '../store/mode';
import { backendAssistantInterpret, backendSupportAnswer, confirmAssistantProposal,
  discardAssistantProposal, prepareAssistantCancel, prepareAssistantOrder } from '../store/backend-api';
import { useAppState, useCurrentUser } from '../store/store';
import { AsyncButton, ErrorAlert, SimulatedBadge, useCommand } from './ui';
import { CartSummary } from './orders';
import { PaymentPanel } from './PaymentPanel';

const VOICE_SAMPLES = [
  { label: 'English', text: '2 iced lattes and a croissant from Outlet A' },
  { label: 'Egyptian Arabic', text: 'عايز ٢ لاتيه مثلج وكرواسون من منفذ أ' },
];

const WELCOME = {
  id: 'welcome',
  from: 'assistant',
  text: 'Hi! Ask about your order, our policies, or type what you would like to eat. You can write in English or Egyptian Arabic.',
};

export function SupportAssistant() {
  const state = useAppState();
  const user = useCurrentUser();
  const [messages, setMessages] = useState([WELCOME]);
  const [input, setInput] = useState('');
  const [pendingText, setPendingText] = useState(null);
  const [action, setAction] = useState(null);
  const [method, setMethod] = useState('card');
  const [proposal, setProposal] = useState(null);
  const [micError, setMicError] = useState(null);
  const [listening, setListening] = useState(false);
  const recognition = useRef(null);
  const nextId = useRef(1);
  useEffect(() => () => recognition.current?.abort(), []);

  const prepareDraft = useCommand(prepareAssistantOrder);
  const prepareCancel = useCommand(prepareAssistantCancel);
  const placeDraft = useCommand(backendEnabled ? confirmAssistantProposal : api.placeAssistantOrder);
  const cancelOrder = useCommand(backendEnabled ? confirmAssistantProposal : api.cancelOrder);

  const say = (from, text, extra = {}) => {
    nextId.current += 1;
    const message = { id: nextId.current, from, text, ...extra };
    setMessages((current) => [...current, message]);
    return message;
  };

  const transcriptWith = (...extra) =>
    [...messages, ...extra].filter((m) => m.id !== 'welcome').map(({ from, text }) => ({ from, text }));

  const send = async (text, viaVoice = false, confidence) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const userMessage = say('user', trimmed, { viaVoice });
    setInput('');
    setAction(null);
    setProposal(null);

    const result = backendEnabled
      ? await backendAssistantInterpret(trimmed, pendingText, confidence)
      : { ok: true, ...interpret(trimmed, { state, user, pendingText }) };
    if (!result.ok) {
      say('assistant', result.error ?? 'The assistant is unavailable. Use the normal controls or try again.');
      return;
    }
    let reply = result;
    if (backendEnabled && reply.kind === 'text' && /I did not catch that/i.test(reply.text)) {
      const answer = await backendSupportAnswer(trimmed);
      if (answer.ok) reply = { ...reply, text: answer.answer };
    }
    setPendingText(reply.kind === 'clarify' ? reply.pendingText : null);
    if (reply.kind !== 'escalate') say('assistant', reply.text, { link: reply.link });

    if (reply.kind === 'draft') setAction({ type: 'draft', draft: reply.draft });
    if (reply.kind === 'confirm_cancel') setAction({ type: 'cancel', orderId: reply.orderId });
    if (reply.kind === 'escalate') {
      Promise.resolve(api.escalateToHuman({ reason: reply.reason,
        transcript: transcriptWith(userMessage), idempotencyKey: crypto.randomUUID() }))
        .then((result) => {
          say('assistant', result.ok ? 'Your request was sent to the support team. You can follow it in your support cases.'
            : `I could not send this to the team: ${result.error}`);
        }).catch(() => {
          say('assistant', 'I could not send this to the team. Please try again.');
        });
    }
  };

  const requestPerson = () => send('I want to talk to a person');

  const voice = (sample) => {
    if (state.demo.microphone === 'denied') {
      setMicError('Microphone access is unavailable. Type your request instead.');
      return;
    }
    setMicError(null);
    send(sample.text, true);
  };

  const speak = (locale) => {
    setMicError(null);
    try {
      recognition.current?.abort();
      const adapter = startBrowserSpeech({ locale,
        onResult: (transcript, confidence) => send(transcript, true, confidence),
        onError: setMicError, onEnd: () => setListening(false) });
      if (!adapter) {
        setMicError('Speech recognition is unavailable in this browser. Type your request instead.');
        return;
      }
      recognition.current = adapter;
      setListening(true);
    } catch {
      setListening(false);
      setMicError('Could not start speech recognition. Type your request instead.');
    }
  };

  const confirmDraft = async () => {
    const result = backendEnabled
      ? await placeDraft.run(proposal.id)
      : await placeDraft.run(action.draft, method);
    if (result.ok) {
      setAction(null);
      setProposal(null);
      say('assistant', `Order ${orderNumber(result.orderId)} is placed and in the queue.`, { link: { to: `/orders/${result.orderId}`, label: 'Track this order' } });
    }
  };

  const confirmCancel = async () => {
    const result = backendEnabled
      ? await cancelOrder.run(proposal.id)
      : await cancelOrder.run(action.orderId, 'original');
    if (result.ok) {
      setAction(null);
      setProposal(null);
      say('assistant', `Order ${orderNumber(action.orderId)} is cancelled and your refund is recorded.`);
    }
  };

  const discard = () => {
    if (backendEnabled && proposal) void discardAssistantProposal(proposal.id);
    setAction(null);
    setProposal(null);
    say('assistant', 'Discarded. Nothing was placed or changed.');
  };

  return (
    <div className="card">
      <div className="card-header d-flex flex-wrap justify-content-between align-items-center gap-2 bg-white">
        <span className="fw-bold d-inline-flex align-items-center gap-2"><Bot size={18} aria-hidden="true" /> OtlobAUC assistant</span>
        <SimulatedBadge>{backendEnabled ? 'Assistant with optional AI support' : 'Simulated AI and voice'}</SimulatedBadge>
      </div>

      <div className="chat-log" role="log" aria-live="polite" aria-label="Conversation">
        {messages.map((message) => (
          <div key={message.id} className={`chat-row ${message.from}`}>
            <div className="chat-bubble" dir="auto">
              {message.viaVoice && <span className="d-block small opacity-75"><Mic size={12} aria-hidden="true" /> {backendEnabled ? 'Voice transcript' : 'Voice transcript (simulated)'}</span>}
              {message.text}
              {message.link && <div className="mt-1"><Link to={message.link.to}>{message.link.label}</Link></div>}
            </div>
          </div>
        ))}

        {action?.type === 'draft' && (
          <div className="card draft-card" data-testid="draft-card">
            <div className="card-body">
              <h3 className="h6">{action.draft.outletName}</h3>
              <CartSummary lines={action.draft.resolved} />
              <p className="small text-body-secondary mt-2">Estimated wait ~{action.draft.waitMinutes} min</p>
              <PaymentPanel name="assistant-payment" method={method} onChange={(next) => {
                if (backendEnabled && proposal) void discardAssistantProposal(proposal.id);
                setProposal(null);
                setMethod(next);
              }} amount={action.draft.total} />
              {backendEnabled && proposal && <p className="small mt-2 mb-0" role="status">{proposal.summary}. Confirm within five minutes.</p>}
              {prepareDraft.error && <div className="mt-2"><ErrorAlert>{prepareDraft.error}</ErrorAlert></div>}
              {placeDraft.error && <div className="mt-2"><ErrorAlert>{placeDraft.error}</ErrorAlert></div>}
              <div className="d-flex gap-2 mt-3">
                <button type="button" className="btn btn-outline-secondary flex-fill" onClick={discard}>Discard</button>
                {backendEnabled && !proposal
                  ? <AsyncButton className="flex-fill" pending={prepareDraft.pending} onClick={async () => {
                    const result = await prepareDraft.run(action.draft, method);
                    if (result.ok) setProposal(result.proposal);
                  }}>Review payment</AsyncButton>
                  : <AsyncButton className="flex-fill" pending={placeDraft.pending} onClick={confirmDraft}>Confirm · {money(action.draft.total)}</AsyncButton>}
              </div>
            </div>
          </div>
        )}

        {action?.type === 'cancel' && (
          <div className="card draft-card">
            <div className="card-body">
              {backendEnabled && proposal && <p className="small" role="status">{proposal.summary}. Confirm within five minutes.</p>}
              {prepareCancel.error && <div className="mb-2"><ErrorAlert>{prepareCancel.error}</ErrorAlert></div>}
              {cancelOrder.error && <div className="mb-2"><ErrorAlert>{cancelOrder.error}</ErrorAlert></div>}
              <div className="d-flex gap-2">
                <button type="button" className="btn btn-outline-secondary flex-fill" onClick={discard}>Keep order</button>
                {backendEnabled && !proposal
                  ? <AsyncButton variant="danger" className="flex-fill" pending={prepareCancel.pending} onClick={async () => {
                    const result = await prepareCancel.run(action.orderId, 'original');
                    if (result.ok) setProposal(result.proposal);
                  }}>Review cancellation</AsyncButton>
                  : <AsyncButton variant="danger" className="flex-fill" pending={cancelOrder.pending} onClick={confirmCancel}>Confirm cancellation</AsyncButton>}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="card-footer bg-white">
        {micError && <div className="mb-2"><ErrorAlert>{micError}</ErrorAlert></div>}
        <div className="d-flex flex-wrap gap-2 align-items-center mb-2">
          <span className="small text-body-secondary">{backendEnabled ? 'Speak:' : 'Try voice:'}</span>
          {VOICE_SAMPLES.map((sample) => (
            <button key={sample.label} type="button" className="btn btn-sm btn-outline-primary d-inline-flex align-items-center gap-1"
              disabled={backendEnabled && listening}
              onClick={() => backendEnabled ? speak(sample.label === 'English' ? 'en-US' : 'ar-EG') : voice(sample)}>
              <Mic size={13} aria-hidden="true" /> {sample.label}
            </button>
          ))}
          {backendEnabled && listening && <span className="small" role="status">Listening…</span>}
          <button type="button" className="btn btn-sm btn-outline-secondary d-inline-flex align-items-center gap-1 ms-md-auto" onClick={requestPerson}>
            <UserRound size={13} aria-hidden="true" /> Talk to a person
          </button>
        </div>
        <form className="input-group" onSubmit={(e) => { e.preventDefault(); send(input); }}>
          <label className="visually-hidden" htmlFor="assistant-input">Message the assistant</label>
          <input id="assistant-input" className="form-control" dir="auto" value={input} placeholder="Type a message" onChange={(e) => setInput(e.target.value)} />
          <button type="submit" className="btn btn-primary" aria-label="Send message"><Send size={17} aria-hidden="true" /></button>
        </form>
      </div>
    </div>
  );
}
