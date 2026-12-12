/* global api, apiKey, showToast, refreshDashboard, ui, $, $$, escapeHTML */

// The two stops before a video is made: check the script, then listen to the voiceover.
const draftState = { jobId: null, draft: null, audioUrl: null, watching: null };

const draftPath = (suffix = '') => `/api/jobs/${encodeURIComponent(draftState.jobId)}${suffix}`;

function draftEdits() {
  return {
    title: $('#draft-title').value,
    hook: $('#draft-hook').value,
    sections: $$('.draft-section').map(section => {
      const text = section.querySelector('textarea');
      return { title: section.querySelector('input').value, ...(text ? { text: text.value } : {}) };
    }),
    closing: $('#draft-closing').value
  };
}

// Anything typed but not saved yet, which the voiceover would not have.
const draftChanged = () => Boolean(draftState.draft) && JSON.stringify(draftEdits()) !== draftState.saved;

function updateDraftButtons() {
  const { step } = draftState.draft;
  const stale = step === 'voice' && draftChanged();
  $('#draft-next').textContent = step === 'script' ? 'Create voiceover' : stale ? 'Save and remake voiceover' : 'Generate video';
  $('#draft-note').textContent = step === 'script'
    ? 'Read it and change anything you like. The voiceover reads exactly this text.'
    : stale ? 'You changed the script, so the voiceover has to be made again.'
      : 'Listen to it. Generating the video makes the thumbnail and pictures, which is the costly part.';
}

async function loadVoiceover() {
  const key = apiKey();
  const response = await fetch(draftPath('/voiceover'), {
    headers: { ...(key ? { 'x-api-key': key } : {}), ...(ui.workspaceId ? { 'x-workspace-id': ui.workspaceId } : {}) }
  });
  if (!response.ok) throw new Error('The voiceover file could not be loaded');
  URL.revokeObjectURL(draftState.audioUrl);
  draftState.audioUrl = URL.createObjectURL(await response.blob());
  $('#draft-audio').src = draftState.audioUrl;
}

async function renderDraft(draft) {
  draftState.draft = draft;
  $('#draft-heading').textContent = draft.step === 'script' ? 'Check the script' : 'Check the voiceover';
  $('#draft-length').textContent = `${draft.words} words, about ${draft.minutes} minutes spoken`;
  $('#draft-facts').hidden = !draft.facts?.length;
  $('#draft-facts ul').innerHTML = (draft.facts || []).map(fact => `<li>${escapeHTML(fact)}</li>`).join('');
  $('#draft-title').value = draft.title;
  $('#draft-hook').value = draft.hook;
  $('#draft-sections').innerHTML = draft.sections.map((section, index) => `<fieldset class="draft-section">
    <label><span>Part ${index + 1}</span><input value="${escapeHTML(section.title)}" maxlength="200"></label>
    ${section.text === null ? '<small>This part is a list and is read as written.</small>'
    : `<textarea rows="5" aria-label="Part ${index + 1} text">${escapeHTML(section.text)}</textarea>`}
  </fieldset>`).join('');
  $('#draft-closing').value = draft.closing;
  draftState.saved = JSON.stringify(draftEdits());
  $('#draft-voice').hidden = draft.step !== 'voice';
  $('#draft-audio').removeAttribute('src');
  updateDraftButtons();
  if (draft.step === 'voice') await loadVoiceover();
}

async function openDraft(jobId) {
  draftState.jobId = jobId;
  try {
    await renderDraft(await api(draftPath('/draft')));
    const dialog = $('#draft-dialog');
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('form').scrollTop = 0;
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function saveDraft() {
  if (!draftChanged()) return false;
  await renderDraft(await api(draftPath('/script'), { method: 'PUT', body: JSON.stringify(draftEdits()) }));
  return true;
}

// Runs the next step, or an earlier one again, and waits for the job to stop.
async function sendDraft(action, message) {
  await api(draftPath(action), { method: 'POST', body: '{}' });
  draftState.watching = draftState.jobId;
  $('#draft-dialog').close();
  $('#draft-audio').pause();
  showToast(message);
  await refreshDashboard(true);
}

async function onDraftClick(action) {
  const { step } = draftState.draft;
  if (action === 'save') {
    showToast(await saveDraft() ? 'Script saved.' : 'Nothing has changed.');
    await refreshDashboard(true);
  } else if (action === 'next') {
    const saved = await saveDraft();
    const making = step === 'script' || saved;
    await sendDraft('/continue', making ? 'Making the voiceover…' : 'Making the video…');
  } else if (action === 'rewrite') {
    if (window.confirm('Write a new script? Your changes to this one are lost.')) await sendDraft('/redo/script', 'Writing a new script…');
  } else if (action === 'revoice') {
    await saveDraft();
    // Saving a changed script already leaves no voiceover to remake.
    await sendDraft(draftState.draft.step === 'voice' ? '/redo/voice' : '/continue', 'Making the voiceover…');
  } else if (action === 'discard') {
    if (!window.confirm('Discard this video? The script and voiceover will not be used.')) return;
    await api(draftPath('/cancel'), { method: 'POST', body: '{}' });
    $('#draft-dialog').close();
    showToast('Discarded.');
    await refreshDashboard(true);
  }
}

// Called after each refresh: opens the next stop for the video that was just asked for.
function followDraft(jobs) {
  const job = jobs.find(item => item.id === draftState.watching);
  if (!job) return;
  if (job.status === 'awaiting_review') {
    draftState.watching = null;
    if (!document.querySelector('dialog[open]')) openDraft(job.id);
    else showToast('Your video is ready for you to check. Open it from Overview.');
  } else if (['completed', 'failed', 'cancelled'].includes(job.status)) {
    draftState.watching = null;
  }
}

$('#draft-dialog').addEventListener('click', async event => {
  const button = event.target.closest('[data-draft]');
  if (!button) return;
  button.disabled = true;
  try {
    await onDraftClick(button.dataset.draft);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});
$('#draft-dialog').addEventListener('input', () => draftState.draft && updateDraftButtons());
$('#draft-dialog').addEventListener('close', () => $('#draft-audio').pause());
$('#draft-form').addEventListener('submit', event => event.preventDefault());
document.addEventListener('click', event => {
  const open = event.target.closest('[data-open-draft]');
  if (open) openDraft(open.dataset.openDraft);
});

window.watchDraft = jobId => { draftState.watching = jobId; };
window.followDraft = followDraft;
