/**
 * Live progress for `npm run test:mine`: one line per test as it finishes, tagged with its subsystem,
 * then a per-subsystem summary. Files run in parallel (3 workers), so lines from different subsystems interleave.
 */
import { basename } from 'node:path';

const color = !process.env.NO_COLOR && Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);
const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const green = (t) => paint('32', t);
const red = (t) => paint('31', t);
const dim = (t) => paint('2', t);
const bold = (t) => paint('1', t);

const NAMES = {
  S06: 'Order editing & cancellation',
  S07: 'Delivery requests & bidding',
  S08: 'Tracking & cancellation',
  S09: 'QR handoffs',
  S10: 'Wallet & withdrawals',
};

function subsystemOf(file) {
  const match = /^s(\d{2})-/.exec(basename(file ?? ''));
  return match ? `S${match[1]}` : 'Other';
}

function errorText(error) {
  const cause = error?.cause ?? error;
  const message = cause?.message ?? String(cause);
  return message.split('\n').slice(0, 8).join('\n');
}

export default async function* reporter(source) {
  const stats = {};
  const failures = [];
  const started = Date.now();
  let done = 0;
  let passed = 0;
  let failed = 0;
  yield bold(`\nRunning S06–S10 tests with 3 workers…\n\n`);
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { data } = event;
    if (data.details?.type === 'suite' || !data.file || data.name === data.file) continue;
    const id = subsystemOf(data.file);
    const row = (stats[id] ??= { passed: 0, failed: 0, ms: 0 });
    const ms = Math.round(data.details?.duration_ms ?? 0);
    row.ms += ms;
    done += 1;
    const counter = dim(`[${String(done).padStart(3)} · ${green(`${passed + (event.type === 'test:pass' ? 1 : 0)}✔`)} ${failed + (event.type === 'test:fail' ? 1 : 0) ? red(`${failed + (event.type === 'test:fail' ? 1 : 0)}✖`) : '0✖'}]`);
    if (event.type === 'test:pass') {
      passed += 1;
      row.passed += 1;
      yield `${counter} ${green('✅')} ${bold(id)} ${data.name} ${dim(`${ms}ms`)}\n`;
    } else {
      failed += 1;
      row.failed += 1;
      const where = data.line ? `${data.file.replace(process.cwd() + '/', '')}:${data.line}` : data.file;
      failures.push({ id, name: data.name, where, message: errorText(data.details?.error) });
      yield `${counter} ${red('❌')} ${bold(id)} ${data.name} ${dim(`${ms}ms`)}\n${red(errorText(data.details?.error).replace(/^/gm, '      '))}\n`;
    }
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  let summary = `\n${bold('Summary by subsystem')}\n`;
  summary += `${'Subsystem'.padEnd(38)}${'Passed'.padStart(8)}${'Failed'.padStart(8)}${'Time'.padStart(10)}\n`;
  for (const id of Object.keys(stats).sort()) {
    const row = stats[id];
    const label = `${row.failed ? '❌' : '✅'} ${id} ${NAMES[id] ?? ''}`;
    summary += `${label.padEnd(38)}${String(row.passed).padStart(8)}${(row.failed ? red(String(row.failed)) : String(row.failed)).padStart(8)}${`${(row.ms / 1000).toFixed(1)}s`.padStart(10)}\n`;
  }
  summary += `${'─'.repeat(64)}\n`;
  summary += `${bold('Total'.padEnd(37))}${green(String(passed).padStart(8))}${(failed ? red(String(failed)) : String(failed)).padStart(8)}${`${seconds}s`.padStart(10)}\n`;
  if (failures.length) {
    summary += `\n${red(bold(`${failures.length} failing test(s):`))}\n`;
    for (const f of failures) summary += `  ${red('❌')} ${bold(f.id)} ${f.name}\n     ${dim(f.where)}\n`;
  } else {
    summary += `\n${green(bold('All tests passed ✅'))}\n`;
  }
  yield summary;
}
