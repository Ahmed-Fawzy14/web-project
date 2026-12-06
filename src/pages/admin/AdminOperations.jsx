import { useEffect, useState } from 'react';
import { AsyncButton, ErrorAlert, SuccessAlert } from '../../components/ui';
import { formatDateTime, money } from '../../domain/format';
import { decideWithdrawal, loadAdminOperations, recordMissedPickup, resolveDeliveryProblem } from '../../store/backend-api';

function ProblemCard({ delivery, reload }) {
  const [outcome, setOutcome] = useState('refund_customer');
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const submit = async () => {
    if (!note.trim()) return setError('Enter the reason for the decision.');
    setPending(true);
    const result = await resolveDeliveryProblem(delivery.id, outcome, note);
    setPending(false);
    if (result.ok) reload();
    else setError(result.error);
  };
  return <article className="card p-3">
    <h3 className="h6">Order {delivery.orderId} · Delivery {delivery.id}</h3>
    <p className="small mb-2">Reported problem: {delivery.problemReason}</p>
    <label className="form-label" htmlFor={`outcome-${delivery.id}`}>Decision</label>
    <select className="form-select mb-2" id={`outcome-${delivery.id}`} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
      <option value="refund_customer">Refund customer</option>
      <option value="pay_courier">Pay courier</option>
      <option value="split">Split delivery fee</option>
    </select>
    <label className="form-label" htmlFor={`note-${delivery.id}`}>Decision note</label>
    <textarea className="form-control mb-2" id={`note-${delivery.id}`} value={note} onChange={(event) => setNote(event.target.value)} />
    {error && <div className="mb-2"><ErrorAlert>{error}</ErrorAlert></div>}
    <AsyncButton pending={pending} onClick={submit}>Resolve problem</AsyncButton>
  </article>;
}

function WithdrawalCard({ withdrawal, reload }) {
  const [detail, setDetail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const decide = async (decision) => {
    if (!detail.trim()) return setError(decision === 'paid' ? 'Enter the transfer reference.' : 'Enter the rejection reason.');
    setPending(true);
    const result = await decideWithdrawal(withdrawal.id, decision, detail);
    setPending(false);
    if (result.ok) reload();
    else setError(result.error);
  };
  return <article className="card p-3">
    <h3 className="h6">{money(withdrawal.amountPiastres / 100)} · Courier {withdrawal.accountId}</h3>
    <p className="small text-body-secondary">Requested {formatDateTime(withdrawal.createdAt)}
      {withdrawal.overdue && ' · Past the 48-hour target'}</p>
    <label className="form-label" htmlFor={`detail-${withdrawal.id}`}>Transfer reference or rejection reason</label>
    <input className="form-control mb-2" id={`detail-${withdrawal.id}`} value={detail} onChange={(event) => setDetail(event.target.value)} />
    {error && <div className="mb-2"><ErrorAlert>{error}</ErrorAlert></div>}
    <div className="d-flex gap-2">
      <AsyncButton pending={pending} onClick={() => decide('paid')}>Record paid</AsyncButton>
      <AsyncButton variant="outline-danger" pending={pending} onClick={() => decide('rejected')}>Reject</AsyncButton>
    </div>
  </article>;
}

export default function AdminOperations() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [incidentId, setIncidentId] = useState('');
  const [incidentNote, setIncidentNote] = useState('');
  const [incidentDone, setIncidentDone] = useState(false);
  const [pending, setPending] = useState(false);
  const reload = async () => {
    const result = await loadAdminOperations();
    if (result.ok) { setData(result); setError(null); }
    else setError(result.error);
  };
  useEffect(() => { void reload(); }, []);
  const record = async () => {
    if (!incidentId.trim() || !incidentNote.trim()) return setError('Enter a delivery ID and evidence note.');
    setPending(true);
    const result = await recordMissedPickup(incidentId.trim(), incidentNote.trim());
    setPending(false);
    if (result.ok) {
      setIncidentDone(true); setIncidentId(''); setIncidentNote(''); setError(null); void reload();
    } else setError(result.error);
  };
  return <div className="d-grid gap-4">
    {error && <ErrorAlert>{error}</ErrorAlert>}
    {!data && !error && <p role="status">Loading admin operations…</p>}
    {data && <>
      <section>
        <h2 className="h5">Delivery problems</h2>
        {data.problems.length ? <div className="row g-3">{data.problems.map((delivery) =>
          <div className="col-lg-6" key={delivery.id}><ProblemCard delivery={delivery} reload={reload} /></div>)}</div>
          : <p className="text-body-secondary">No delivery problems await a decision.</p>}
      </section>
      <section>
        <h2 className="h5">Withdrawal requests</h2>
        <p className="small text-body-secondary">Record a payment only after the transfer was completed outside this app.</p>
        {data.withdrawals.length ? <div className="row g-3">{data.withdrawals.map((withdrawal) =>
          <div className="col-lg-6" key={withdrawal.id}><WithdrawalCard withdrawal={withdrawal} reload={reload} /></div>)}</div>
          : <p className="text-body-secondary">No withdrawals await a decision.</p>}
      </section>
      <section>
        <h2 className="h5">Reliability review</h2>
        {data.flags.length > 0 && <ul>{data.flags.map((flag) =>
          <li key={`${flag.role}-${flag.accountId}`}>{flag.accountId} ({flag.role}): {flag.disputedNoShows} disputed no-shows</li>)}</ul>}
        <div className="card p-3">
          <p className="small">Record a missed pickup only after checking the delivery evidence. One incident can be recorded per delivery.</p>
          <label className="form-label" htmlFor="incident-id">Delivery ID</label>
          <input className="form-control mb-2" id="incident-id" value={incidentId} onChange={(event) => setIncidentId(event.target.value)} />
          <label className="form-label" htmlFor="incident-note">Evidence note</label>
          <textarea className="form-control mb-2" id="incident-note" value={incidentNote} onChange={(event) => setIncidentNote(event.target.value)} />
          {incidentDone && <div className="mb-2"><SuccessAlert>Incident recorded.</SuccessAlert></div>}
          <AsyncButton pending={pending} onClick={record}>Record missed pickup</AsyncButton>
        </div>
      </section>
      <section>
        <h2 className="h5">Recent admin actions</h2>
        {data.actions.length ? <ul className="list-group">{data.actions.map((action, index) =>
          <li className="list-group-item small" key={index}>
            {formatDateTime(action.at)} · {action.action.replaceAll('_', ' ')} · {action.targetId}
          </li>)}</ul> : <p className="text-body-secondary">No actions recorded yet.</p>}
      </section>
    </>}
  </div>;
}
