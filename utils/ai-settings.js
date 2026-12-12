const fs = require('fs');
const path = require('path');
const axios = require('axios');

// Which service does each job, for every channel. Keys stay in .env; this only
// holds choices. Nothing is read until load() is called, so tests and scripts
// keep the plain environment behaviour.
const DEFAULTS = {
  text: { provider: 'auto', model: '' },
  voice: { provider: 'auto', openrouterModel: 'google/gemini-3.8-flash-tts', openrouterVoice: 'Kore' },
  pictures: { provider: 'auto', fallback: true, openrouterModel: 'google/gemini-3.1-flash-image' }
};
const CHOICES = {
  text: ['auto', 'anthropic', 'openrouter', 'gemini'],
  voice: ['auto', 'openrouter', 'gemini', 'elevenlabs', 'openai'],
  pictures: ['auto', 'gemini', 'openrouter', 'openai']
};
const MODEL_ID = /^[\w.:/-]{0,100}$/;
const VOICE_ID = /^[\w.: ()-]{0,120}$/;

let file = null;
let current = merge({});
let version = 0;
let voiceCatalog = null;

function merge(stored) {
  return Object.fromEntries(Object.entries(DEFAULTS).map(([job, values]) => [job, { ...values, ...stored?.[job] }]));
}

function load(dataRoot) {
  file = path.join(dataRoot, 'ai-settings.json');
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Not saved yet.
  }
  current = merge(stored);
  version += 1;
  return current;
}

const invalid = message => Object.assign(new Error(message), { status: 400 });

function save(changes) {
  const next = merge(current);
  for (const [job, values] of Object.entries(changes || {})) {
    if (!DEFAULTS[job]) continue;
    for (const [field, value] of Object.entries(values || {})) {
      if (!(field in DEFAULTS[job])) continue;
      if (field === 'fallback') {
        next[job][field] = Boolean(value);
        continue;
      }
      const text = String(value ?? '').trim();
      if (field === 'provider' && !CHOICES[job].includes(text)) throw invalid(`Unsupported ${job} provider`);
      if (/model$/i.test(field) && !MODEL_ID.test(text)) throw invalid('That model name is not valid');
      if (field === 'openrouterVoice' && !VOICE_ID.test(text)) throw invalid('That voice name is not valid');
      // An emptied model or voice goes back to the default.
      next[job][field] = text || DEFAULTS[job][field];
    }
  }
  current = next;
  version += 1;
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(current, null, 2));
  }
  return current;
}

// OpenRouter publishes its speech models, their voices and formats without a key.
async function speechModels() {
  if (!voiceCatalog) {
    const { data } = await axios.get('https://openrouter.ai/api/v1/audio/speech/models', { timeout: 15000 });
    voiceCatalog = data.data.map(model => {
      const parameters = model.output_modalities?.[0]?.supported_parameters || {};
      return {
        id: model.id,
        name: model.name,
        voices: parameters.voice?.values || [],
        formats: parameters.response_format?.values || []
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }
  return voiceCatalog;
}

module.exports = {
  load,
  save,
  speechModels,
  get: () => current,
  version: () => version
};
