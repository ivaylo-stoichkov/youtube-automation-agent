/* global api, apiKey, showToast, ui, $, escapeHTML */

// AI settings page: which service writes, speaks and draws.
const AI_KEY_NAMES = { anthropic: 'Anthropic', gemini: 'Google Gemini', openrouter: 'OpenRouter', elevenlabs: 'ElevenLabs', openai: 'OpenAI' };
const aiState = { data: null };

const aiField = name => $('#ai-form').elements[name];

function renderVoices() {
  const provider = aiField('voiceProvider').value;
  for (const label of $('#ai-form').querySelectorAll('[data-openrouter-voice]')) label.hidden = provider !== 'openrouter';
  const model = aiState.data?.speechModels.find(item => item.id === aiField('voiceModel').value);
  $('#ai-voices').innerHTML = (model?.voices || []).map(voice => `<option value="${escapeHTML(voice)}"></option>`).join('');
}

function renderAISettings() {
  const { settings, keys, writer, speechModels } = aiState.data;
  $('#ai-keys').innerHTML = Object.entries(AI_KEY_NAMES).map(([id, name]) =>
    `<li class="${keys[id] ? '' : 'missing'}">${keys[id] ? '✓' : '–'} ${name} ${keys[id] ? 'key found' : 'no key'}</li>`).join('');
  aiField('textProvider').value = settings.text.provider;
  aiField('textModel').value = settings.text.model;
  $('#ai-writer').textContent = writer.provider ? `Now writing with ${writer.provider}, model ${writer.model}.` : 'No writing service is available.';

  const models = speechModels.some(item => item.id === settings.voice.openrouterModel)
    ? speechModels
    : [{ id: settings.voice.openrouterModel, name: settings.voice.openrouterModel }, ...speechModels];
  aiField('voiceModel').innerHTML = models.map(item => `<option value="${escapeHTML(item.id)}">${escapeHTML(item.name)}</option>`).join('');
  aiField('voiceModel').value = settings.voice.openrouterModel;
  aiField('voiceProvider').value = settings.voice.provider;
  aiField('voice').value = settings.voice.openrouterVoice;
  aiField('pictureProvider').value = settings.pictures.provider;
  aiField('pictureFallback').checked = settings.pictures.fallback;
  const { channelVoice } = aiState.data;
  const overrides = [
    channelVoice.provider !== 'auto' && keys[channelVoice.provider] !== false ? `the service "${channelVoice.provider}"` : '',
    channelVoice.voice ? `the voice "${channelVoice.voice}"` : ''
  ].filter(Boolean).join(' and ');
  $('#ai-channel-voice').textContent = overrides ? `This channel uses ${overrides} from Channel setup instead.` : '';
  renderVoices();
}

async function loadAISettings() {
  try {
    aiState.data = await api('/api/ai-settings');
    renderAISettings();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function saveAISettings() {
  const { result } = await api('/api/ai-settings', {
    method: 'PUT',
    body: JSON.stringify({
      text: { provider: aiField('textProvider').value, model: aiField('textModel').value },
      voice: { provider: aiField('voiceProvider').value, openrouterModel: aiField('voiceModel').value, openrouterVoice: aiField('voice').value },
      pictures: { provider: aiField('pictureProvider').value, fallback: aiField('pictureFallback').checked }
    })
  });
  aiState.data = result;
  renderAISettings();
}

async function playSample(button) {
  button.disabled = true;
  button.textContent = 'Making sample…';
  try {
    await saveAISettings();
    // Audio comes back as a file, so this cannot go through api().
    const response = await fetch('/api/ai-settings/voice-sample', {
      method: 'POST',
      headers: {
        ...(apiKey() ? { 'x-api-key': apiKey() } : {}),
        ...(ui.workspaceId ? { 'x-workspace-id': ui.workspaceId } : {})
      }
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'The sample could not be made');
    const audio = $('#ai-audio');
    URL.revokeObjectURL(audio.src);
    audio.src = URL.createObjectURL(await response.blob());
    audio.hidden = false;
    await audio.play().catch(() => {});
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Save and hear a sample';
  }
}

$('#ai-form').addEventListener('change', event => {
  if (event.target.name === 'voiceModel') {
    const model = aiState.data?.speechModels.find(item => item.id === event.target.value);
    // The old voice rarely exists on the new model.
    if (model?.voices.length && !model.voices.includes(aiField('voice').value)) aiField('voice').value = model.voices[0];
  }
  if (['voiceModel', 'voiceProvider'].includes(event.target.name)) renderVoices();
});

$('#ai-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await saveAISettings();
    showToast('AI settings saved.');
  } catch (error) {
    showToast(error.message, 'error');
  }
});

$('#ai-sample').addEventListener('click', event => playSample(event.currentTarget));

// Load when the page is opened, including a direct visit to #ai.
function openAISettings() {
  if (ui.currentView === 'ai') loadAISettings();
}
window.addEventListener('hashchange', openAISettings);
openAISettings();
