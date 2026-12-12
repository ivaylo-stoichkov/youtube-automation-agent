// Every paid AI call is written here, one JSON line each, for the Spending page.
// Nothing is written until load() is called, so tests record nothing.
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

// USD per million tokens: [input, output, cached input]. Checked December 2026.
// Google's 3.8 models double in price on 1 January 2027.
const afterRise = () => Date.now() >= Date.UTC(2027, 0, 1);
const PRICES = [
  [/^claude-fable-5-2|^claude-mythos-5-2/, () => [8, 40, 0.2]],
  [/^claude-fable|^claude-mythos/, () => [10, 50, 1]],
  [/^claude-opus-5-5/, () => [4, 20, 0.2]],
  [/^claude-opus/, () => [5, 25, 0.5]],
  [/^claude-sonnet-5-5/, () => [2, 10, 0.1]],
  [/^claude-sonnet-5/, () => [2, 10, 0.2]],
  [/^claude-sonnet/, () => [3, 15, 0.3]],
  [/^claude-haiku-5-5/, () => [0.1, 0.5, 0.01]],
  [/^claude-haiku/, () => [1, 5, 0.1]],
  [/^gemini-4-hydrogen/, () => [1.5, 7.5, 0.075]],
  [/^gemini-4-neon/, () => [3, 15, 0.15]],
  [/^gemini-4-carbon/, () => [4, 20, 0.2]],
  [/^gemini-3\.8-flash-tts/, () => (afterRise() ? [1, 18] : [0.5, 9])],
  [/^gemini-3\.8-flash/, () => (afterRise() ? [1.5, 7.5, 0.15] : [0.75, 3.75, 0.075])],
  [/^gemini-3\.5-flash-lite/, () => [0.3, 2.5, 0.03]]
];
const GEMINI_IMAGE = { input: 0.5, text: 3, image: 60, fallback: 0.067 };
const GEMINI_VIDEO = { output: 12, tokensPerSecond: 5792 };

const context = new AsyncLocalStorage();
let file = null;
let channelOf = () => 'default';

function load(dataRoot) {
  file = path.join(dataRoot, 'spend.jsonl');
}

function append(line) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch (_error) {
    // Bookkeeping must never stop a video being made.
  }
}

// Taken when a call is made, for costs that are only known a little later.
const tag = () => ({ channel: channelOf() || 'default', jobId: context.getStore()?.jobId || null });

// `cost` is in USD, or null when the price is not known. `basis` says where it
// came from: "billed" by the provider, or "estimate" from the price list above.
function record({ service, model, job, cost = null, basis = 'estimate', units = null, at = null }, from = tag()) {
  const known = Number.isFinite(cost);
  append({
    at: at || new Date().toISOString(),
    service,
    model: model || 'unknown',
    job,
    cost: known ? Number(cost.toFixed(6)) : null,
    basis: known ? basis : 'unpriced',
    units,
    ...from
  });
}

// Calls made inside `work` belong to one video.
const during = (jobId, work) => context.run({ jobId }, work);

function name(title) {
  const jobId = context.getStore()?.jobId;
  if (jobId && title) append({ type: 'video', jobId, title: String(title).slice(0, 200) });
}

function read() {
  const entries = [];
  const videos = {};
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_error) {
    // Nothing spent yet.
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      if (item.type === 'video') videos[item.jobId] = item.title;
      else entries.push(item);
    } catch (_error) {
      // A half-written line is skipped.
    }
  }
  return { entries, videos };
}

function tokenCost(model, { input = 0, output = 0, cached = 0 }) {
  const rate = PRICES.find(([pattern]) => pattern.test(model))?.[1]();
  if (!rate) return null;
  return (input * rate[0] + output * rate[1] + cached * (rate[2] ?? rate[0])) / 1e6;
}

function geminiImageCost(usage) {
  if (!usage) return GEMINI_IMAGE.fallback;
  const image = (usage.candidatesTokensDetails || [])
    .filter(part => part.modality === 'IMAGE').reduce((sum, part) => sum + (part.tokenCount || 0), 0);
  if (!image) return GEMINI_IMAGE.fallback;
  const text = Math.max(0, (usage.candidatesTokenCount || 0) - image) + (usage.thoughtsTokenCount || 0);
  return ((usage.promptTokenCount || 0) * GEMINI_IMAGE.input + text * GEMINI_IMAGE.text + image * GEMINI_IMAGE.image) / 1e6;
}

const geminiVideoCost = seconds => seconds * GEMINI_VIDEO.tokensPerSecond * GEMINI_VIDEO.output / 1e6;

module.exports = {
  load,
  record,
  tag,
  during,
  name,
  read,
  tokenCost,
  geminiImageCost,
  geminiVideoCost,
  setChannel: provider => { channelOf = provider; }
};
