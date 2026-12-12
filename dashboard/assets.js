/* global askConfirm, api, showToast, ui, $, escapeHTML, empty, Image, navigator */

// Channel assets page: profile picture, banner, watermark, description and keywords.
const ASSET_ART = {
  avatar: { name: 'Profile picture', size: '800 × 800', extension: 'png' },
  watermark: { name: 'Watermark', size: '150 × 150', extension: 'png' },
  banner: { name: 'Banner', size: '2560 × 1440', extension: 'jpg' }
};
// The middle of a banner that every screen shows, from computers to phones.
const BANNER_SAFE_AREA = { width: 1546, height: 423 };

const assetState = { data: null, selected: {}, words: null, busy: new Set() };

function assetImageUrl(id) {
  const workspace = assetState.data?.workspaceId;
  return `/api/channel-assets/art/${encodeURIComponent(id)}/image${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''}`;
}

function assetVersions(kind) {
  return (assetState.data?.art || []).filter(item => item.kind === kind);
}

function selectedAsset(kind) {
  const versions = assetVersions(kind);
  return versions.find(item => item.id === assetState.selected[kind]) || versions[0];
}

async function drawBanner(canvas, image, words, guide) {
  await document.fonts.ready;
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const left = (canvas.width - BANNER_SAFE_AREA.width) / 2;
  const top = (canvas.height - BANNER_SAFE_AREA.height) / 2;
  if (words) {
    const maxWidth = BANNER_SAFE_AREA.width * 0.62;
    let size = 150;
    do {
      context.font = `800 ${size}px Inter, system-ui, sans-serif`;
      size -= 5;
    } while (context.measureText(words).width > maxWidth && size >= 60);
    context.textBaseline = 'middle';
    context.lineJoin = 'round';
    context.lineWidth = size * 0.16;
    context.strokeStyle = '#000';
    context.fillStyle = '#fff';
    context.strokeText(words, left + 20, canvas.height / 2, maxWidth);
    context.fillText(words, left + 20, canvas.height / 2, maxWidth);
  }
  if (guide) {
    context.setLineDash([24, 18]);
    context.lineWidth = 5;
    context.strokeStyle = '#ffffffcc';
    context.strokeRect(left, top, BANNER_SAFE_AREA.width, BANNER_SAFE_AREA.height);
    context.setLineDash([]);
  }
}

function loadAssetImage(id) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('The picture could not be loaded'));
    image.src = assetImageUrl(id);
  });
}

async function paintAsset(kind) {
  const item = selectedAsset(kind);
  const canvas = $(`#asset-canvas-${kind}`);
  if (!item || !canvas) return;
  const image = await loadAssetImage(item.id);
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  if (kind === 'banner') await drawBanner(canvas, image, assetState.words.trim(), true);
  else canvas.getContext('2d').drawImage(image, 0, 0);
}

async function downloadAsset(kind) {
  const item = selectedAsset(kind);
  if (!item) return;
  let url = assetImageUrl(item.id);
  // The banner is redrawn so the words are included and the guide is left out.
  if (kind === 'banner' && assetState.words.trim()) {
    const image = await loadAssetImage(item.id);
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    await drawBanner(canvas, image, assetState.words.trim(), false);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    url = URL.createObjectURL(blob);
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = `${kind}.${ASSET_ART[kind].extension}`;
  link.click();
  if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function assetSlot(kind) {
  const spec = ASSET_ART[kind];
  const versions = assetVersions(kind);
  const item = selectedAsset(kind);
  const busy = assetState.busy.has(kind);
  const preview = item
    ? `<canvas id="asset-canvas-${kind}" role="img" aria-label="${spec.name} preview"></canvas>`
    : empty(`No ${spec.name.toLowerCase()} yet.`);
  const words = kind === 'banner' && item
    ? `<label><span class="field-caption">Words on the banner</span><input id="asset-banner-words" maxlength="80" value="${escapeHTML(assetState.words)}"></label>
       <p class="panel-note">The dashed box shows what every screen sees. It is not part of the download.</p>`
    : '';
  const picker = versions.length > 1
    ? `<label><span class="field-caption">Version</span><select data-asset-version="${kind}">${versions.map((version, index) =>
      `<option value="${escapeHTML(version.id)}"${version.id === item.id ? ' selected' : ''}>Version ${versions.length - index}</option>`).join('')}</select></label>`
    : '';
  return `<div class="asset-slot ${kind}">
    <h3>${spec.name} <small class="panel-note">${spec.size}</small></h3>
    ${preview}${words}${picker}
    <div class="form-actions">
      <button type="button" class="button secondary small" data-asset-make="${kind}"${busy ? ' disabled' : ''}>${busy ? 'Making…' : item ? 'Make another' : `Make the ${spec.name.toLowerCase()}`}</button>
      ${item ? `<button type="button" class="button ghost small" data-asset-download="${kind}">Download</button>
      ${kind === 'banner' ? `<button type="button" class="button primary small" data-asset-youtube="banner"${assetState.data?.demoMode ? ' disabled' : ''}>Put on YouTube</button>` : ''}
      <button type="button" class="button danger small" data-asset-delete="${kind}">Delete</button>` : ''}
    </div>
  </div>`;
}

function renderAssetArt() {
  // Profile picture and watermark share the left half; the banner takes the right half.
  $('#asset-art').innerHTML = `<div class="asset-pair">${assetSlot('avatar')}${assetSlot('watermark')}</div>${assetSlot('banner')}`;
  for (const kind of Object.keys(ASSET_ART)) {
    paintAsset(kind).catch(error => showToast(error.message, 'error'));
  }
}

function renderAssetAbout() {
  for (const field of ['description', 'keywords']) {
    const box = $(`#asset-${field}`);
    // Never overwrite something the user is in the middle of typing.
    if (box !== document.activeElement) box.value = assetState.data[field];
    $(`[data-asset-write="${field}"]`).textContent = box.value
      ? (field === 'description' ? 'Write another' : 'Suggest again')
      : (field === 'description' ? 'Write the description' : 'Suggest keywords');
  }
}

async function loadAssets() {
  try {
    assetState.data = await api('/api/channel-assets');
    if (assetState.words === null) assetState.words = assetState.data.channelName;
    renderAssetArt();
    renderAssetAbout();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function putBannerOnYouTube(button) {
  const item = selectedAsset('banner');
  if (!item) return;
  if (!await askConfirm('Change the banner of your live YouTube channel to this picture?', { okLabel: 'Change banner' })) return;
  button.disabled = true;
  button.textContent = 'Sending…';
  try {
    const image = await loadAssetImage(item.id);
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    await drawBanner(canvas, image, assetState.words.trim(), false);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    await api('/api/channel-assets/youtube/banner', { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'X-Confirmed': 'true' }, body: blob });
    showToast('Banner changed on YouTube. It can take a few minutes to show.');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Put on YouTube';
  }
}

async function putAboutOnYouTube(button) {
  const description = $('#asset-description').value.trim();
  const keywords = $('#asset-keywords').value.trim();
  if (!description && !keywords) return showToast('Write a description or keywords first.', 'warning');
  if (!await askConfirm('Change the description and keywords of your live YouTube channel to what is shown here?', { okLabel: 'Update channel' })) return;
  button.disabled = true;
  button.textContent = 'Updating…';
  try {
    const sent = await api('/api/channel-assets/youtube', { method: 'POST', body: JSON.stringify({ description, keywords, confirmed: true }) });
    showToast(`Updated on YouTube for the channel "${sent.channelTitle || 'your channel'}". It can take a few minutes to show.`);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Update on YouTube';
  }
}

async function makeAsset(kind) {
  assetState.busy.add(kind);
  renderAssetArt();
  try {
    const { result } = await api('/api/channel-assets/art', {
      method: 'POST',
      body: JSON.stringify({ kind, notes: $('#asset-art-notes').value })
    });
    assetState.selected[kind] = result.id;
    showToast(`${ASSET_ART[kind].name} made.`);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    assetState.busy.delete(kind);
    await loadAssets();
  }
}

async function deleteAsset(kind) {
  const item = selectedAsset(kind);
  if (!item || !await askConfirm(`Delete this ${ASSET_ART[kind].name.toLowerCase()}? This cannot be undone.`)) return;
  try {
    await api(`/api/channel-assets/art/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    delete assetState.selected[kind];
    await loadAssets();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function saveAssetText(field) {
  const value = $(`#asset-${field}`).value;
  if (!assetState.data || value === assetState.data[field]) return;
  try {
    const { result } = await api('/api/channel-assets/about', {
      method: 'PUT',
      body: JSON.stringify({ [field]: value })
    });
    assetState.data[field] = result[field];
    renderAssetAbout();
    showToast('Saved.');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function writeAssetText(field, button) {
  if ($(`#asset-${field}`).value && !await askConfirm(`Replace the current ${field}?`)) return;
  button.disabled = true;
  button.textContent = 'Writing…';
  try {
    const { result } = await api('/api/channel-assets/about', {
      method: 'POST',
      body: JSON.stringify({ field, notes: $('#asset-about-notes').value })
    });
    assetState.data[field] = result[field];
    $(`#asset-${field}`).value = result[field];
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    renderAssetAbout();
  }
}

$('#assets-view').addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { assetMake, assetDownload, assetDelete, assetWrite, assetCopy, assetYoutube } = button.dataset;
  if (assetYoutube === 'banner') await putBannerOnYouTube(button);
  if (assetYoutube === 'about') await putAboutOnYouTube(button);
  if (assetMake) await makeAsset(assetMake);
  if (assetDownload) await downloadAsset(assetDownload).catch(error => showToast(error.message, 'error'));
  if (assetDelete) await deleteAsset(assetDelete);
  if (assetWrite) await writeAssetText(assetWrite, button);
  if (assetCopy) {
    await navigator.clipboard.writeText($(`#${assetCopy}`).value);
    showToast('Copied.');
  }
});

$('#assets-view').addEventListener('change', async event => {
  const kind = event.target.dataset.assetVersion;
  if (kind) {
    assetState.selected[kind] = event.target.value;
    renderAssetArt();
  }
  if (event.target.id === 'asset-description') await saveAssetText('description');
  if (event.target.id === 'asset-keywords') await saveAssetText('keywords');
});

$('#assets-view').addEventListener('input', event => {
  if (event.target.id !== 'asset-banner-words') return;
  assetState.words = event.target.value;
  paintAsset('banner').catch(error => showToast(error.message, 'error'));
});

// Load when the page is opened, including a direct visit to #assets.
function openAssets() {
  if (ui.currentView === 'assets') loadAssets();
}
window.addEventListener('hashchange', openAssets);
openAssets();
