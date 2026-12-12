/* global api, showToast, ui, $, escapeHTML, empty, FileReader, Image */

// Characters page: the recurring people drawn into this channel's videos.
const CHARACTER_ROLES = { main: 'Main character', cast: 'Supporting cast', off: 'Not used in videos' };
const CHARACTER_POSES = ['Walking', 'Running', 'Sitting on a chair', 'Pointing at the viewer', 'Waving', 'Arms crossed, confident', 'Surprised, hands on cheeks', 'Laughing', 'Sad, head down', 'Side view', 'Back view', 'Close-up of the face'];
const characterState = { data: null, pictures: [], busy: new Set(), posing: new Set() };

// Shrunk in the browser, so a photo straight from a phone still uploads.
function shrinkPicture(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error(`${file.name} is not a picture`));
      image.onload = () => {
        const scale = Math.min(1, 768 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        const context = canvas.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const url = canvas.toDataURL('image/jpeg', 0.85);
        resolve({ name: file.name, url, data: url.slice(url.indexOf(',') + 1) });
      };
      image.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function characterPicture(source, title) {
  return `<button type="button" class="picture-open" data-picture="${escapeHTML(title)}" aria-label="Enlarge ${escapeHTML(title)}"><img src="${source}" alt="${escapeHTML(title)}"></button>`;
}

function openPicture(button) {
  const { src, alt } = button.querySelector('img');
  $('#picture-full').src = src;
  $('#picture-full').alt = alt;
  $('#picture-title').textContent = button.dataset.picture;
  $('#picture-download').href = src;
  $('#picture-download').download = `${button.dataset.picture.replace(/[^\w]+/g, '-')}.png`;
  $('#picture-dialog').showModal();
}

function characterPoses(character, workspace) {
  if (!character.imageVersion) return '';
  const drawing = characterState.posing.has(character.id);
  const poses = (character.poses || []).map(pose => {
    const source = `/api/characters/${character.id}/poses/${pose.id}/image?workspace=${workspace}`;
    return `<li data-pose="${pose.id}">
      ${characterPicture(source, `${character.name}: ${pose.label}`)}
      <span>${escapeHTML(pose.label)}</span>
      <button type="button" class="button ghost small" data-pose-delete>Delete</button>
    </li>`;
  }).join('');
  return `<div class="character-poses">
    <h3>Poses</h3>
    <div class="pose-new">
      <label><span class="field-caption">Position</span><select data-pose-preset>${CHARACTER_POSES.map(pose => `<option>${pose}</option>`).join('')}</select></label>
      <label><span class="field-caption">Or describe your own</span><input data-pose-custom maxlength="120" placeholder="Holding a gold coin, looking up"></label>
      <button type="button" class="button secondary small" data-pose-draw${drawing ? ' disabled' : ''}>${drawing ? 'Drawing…' : 'Draw pose'}</button>
    </div>
    <p class="panel-note">Each pose is one billed picture. Click a picture to see it bigger.</p>
    <ul class="pose-list">${poses}</ul>
  </div>`;
}

function characterCard(character) {
  const busy = characterState.busy.has(character.id);
  const workspace = encodeURIComponent(characterState.data.workspaceId);
  const picture = character.imageVersion
    ? characterPicture(`/api/characters/${character.id}/image?workspace=${workspace}&v=${character.imageVersion}`, character.name)
    : empty('No picture yet.');
  return `<li class="character-card" data-character="${character.id}">
    <div class="character-main">
    ${picture}
    <label><span class="field-caption">Name</span><input data-field="name" maxlength="30" value="${escapeHTML(character.name)}"></label>
    <label><span class="field-caption">Looks like</span><textarea data-field="description" rows="4" maxlength="600">${escapeHTML(character.description)}</textarea></label>
    <label><span class="field-caption">In videos</span><select data-field="role">${Object.entries(CHARACTER_ROLES).map(([value, label]) =>
    `<option value="${value}"${value === character.role ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
    <div class="form-actions">
      <button type="button" class="button secondary small" data-character-draw${busy ? ' disabled' : ''}>${busy ? 'Drawing…' : 'Draw again'}</button>
      <button type="button" class="button danger small" data-character-delete>Delete</button>
    </div>
    </div>
    ${characterPoses(character, workspace)}
  </li>`;
}

function renderCharacters() {
  const list = characterState.data?.characters || [];
  $('#character-list').innerHTML = list.length
    ? list.map(characterCard).join('')
    : `<li class="character-empty">${empty('No characters yet. Videos are made without one.')}</li>`;
}

function renderCharacterPictures() {
  const pictures = characterState.pictures;
  $('#character-pictures').innerHTML = pictures.map((picture, index) =>
    `<li><img src="${picture.url}" alt="${escapeHTML(picture.name)}"><button type="button" class="button ghost small" data-character-unpick="${index}">Remove</button></li>`).join('');
  $('#character-keep').hidden = pictures.length !== 1;
}

async function loadCharacters() {
  try {
    characterState.data = await api('/api/characters');
    renderCharacters();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function withButton(button, label, work) {
  const before = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    await work();
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = before;
  }
}

async function createCharacter(keep, button) {
  await withButton(button, keep ? 'Saving…' : 'Drawing…', async () => {
    const { result } = await api('/api/characters', {
      method: 'POST',
      body: JSON.stringify({
        name: $('#character-name').value,
        description: $('#character-description').value,
        pictures: characterState.pictures.map(picture => picture.data),
        keep
      })
    });
    $('#character-name').value = '';
    $('#character-description').value = '';
    $('#character-file').value = '';
    characterState.pictures = [];
    renderCharacterPictures();
    showToast(`${result.name} created.`);
    await loadCharacters();
  });
}

async function describeCharacter(button) {
  await withButton(button, 'Writing…', async () => {
    const { result } = await api('/api/characters/describe', {
      method: 'POST',
      body: JSON.stringify({ name: $('#character-name').value, description: $('#character-description').value })
    });
    $('#character-description').value = result;
  });
}

async function redrawCharacter(id) {
  characterState.busy.add(id);
  renderCharacters();
  try {
    await api(`/api/characters/${id}/draw`, { method: 'POST' });
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    characterState.busy.delete(id);
    await loadCharacters();
  }
}

async function drawPose(card) {
  const id = card.dataset.character;
  const label = card.querySelector('[data-pose-custom]').value.trim() || card.querySelector('[data-pose-preset]').value;
  characterState.posing.add(id);
  renderCharacters();
  try {
    await api(`/api/characters/${id}/poses`, { method: 'POST', body: JSON.stringify({ label }) });
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    characterState.posing.delete(id);
    await loadCharacters();
  }
}

$('#characters-view').addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.picture !== undefined) return openPicture(button);
  const id = button.closest('[data-character]')?.dataset.character;
  if (button.id === 'character-describe') await describeCharacter(button);
  if (button.id === 'character-draw') await createCharacter(false, button);
  if (button.id === 'character-keep') await createCharacter(true, button);
  if (button.dataset.characterUnpick !== undefined) {
    characterState.pictures.splice(Number(button.dataset.characterUnpick), 1);
    renderCharacterPictures();
  }
  if ('characterDraw' in button.dataset) await redrawCharacter(id);
  if ('poseDraw' in button.dataset) await drawPose(button.closest('[data-character]'));
  if ('poseDelete' in button.dataset && confirm('Delete this pose?')) {
    try {
      await api(`/api/characters/${id}/poses/${button.closest('[data-pose]').dataset.pose}`, { method: 'DELETE' });
    } catch (error) {
      showToast(error.message, 'error');
    }
    await loadCharacters();
  }
  if ('characterDelete' in button.dataset && confirm('Delete this character and its picture?')) {
    try {
      await api(`/api/characters/${id}`, { method: 'DELETE' });
    } catch (error) {
      showToast(error.message, 'error');
    }
    await loadCharacters();
  }
});

$('#characters-view').addEventListener('change', async event => {
  if (event.target.id === 'character-file') {
    try {
      const room = 4 - characterState.pictures.length;
      const files = [...event.target.files];
      if (files.length > room) showToast('Use up to 4 pictures.', 'error');
      characterState.pictures.push(...await Promise.all(files.slice(0, room).map(shrinkPicture)));
      renderCharacterPictures();
    } catch (error) {
      showToast(error.message, 'error');
    }
    event.target.value = '';
    return;
  }
  const id = event.target.closest('[data-character]')?.dataset.character;
  const { field } = event.target.dataset;
  if (!id || !field) return;
  try {
    await api(`/api/characters/${id}`, { method: 'PUT', body: JSON.stringify({ [field]: event.target.value }) });
    showToast('Saved.');
    // Choosing a new main character moves the old one to the cast.
    if (field === 'role') await loadCharacters();
  } catch (error) {
    showToast(error.message, 'error');
    await loadCharacters();
  }
});

// A click on the darkened page around the picture closes it.
$('#picture-dialog').addEventListener('click', event => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});

// Load when the page is opened, including a direct visit to #characters.
function openCharacters() {
  if (ui.currentView === 'characters') loadCharacters();
}
window.addEventListener('hashchange', openCharacters);
openCharacters();
