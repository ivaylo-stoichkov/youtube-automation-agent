const fs = require('fs').promises;
const path = require('path');
const story = require('./character-story');

// Extra thumbnails for a video that already exists, so several can be compared.
const MAX_OPTIONS = 24;

const isReal = thumbnail => Boolean(thumbnail?.path && !thumbnail.simulated);

async function saveAssets(db, productionId, change) {
  // Read again: making a picture takes a while and other assets may have changed.
  const bundle = await db.getProductionBundle(productionId);
  const assets = change(bundle.assets);
  await db.executeQuery('UPDATE productions SET assets = ? WHERE id = ?', [JSON.stringify(assets), productionId]);
}

async function createOptions({ db, generator, dataRoot, bundle, text, count = 1 }) {
  const wording = String(text || '').trim() || bundle.script.thumbnailText || bundle.editorData.title || bundle.script.title;
  if (wording.length > 60) throw new Error('Thumbnail words must be 60 characters or less');
  const character = await story.loadCharacter(db, dataRoot);
  const visual = character ? (await db.getChannelProfile?.())?.visual_style || 'cartoon' : 'eye-catching';
  // The channel look forbids text in the video pictures; a thumbnail needs it.
  const style = visual.replace(/,?\s*no text in images\.?/i, '');
  const script = { ...bundle.script, title: bundle.editorData.title || bundle.script.title, thumbnailText: wording };

  for (let made = 0; made < count; made++) {
    const existing = (await db.getProductionBundle(bundle.id)).assets;
    const options = existing.thumbnailOptions || (isReal(existing.thumbnail) ? [existing.thumbnail] : []);
    if (options.length >= MAX_OPTIONS) throw new Error(`This video already has ${MAX_OPTIONS} thumbnails`);
    const picture = await generator.generateThumbnail(script, style, character, options.length);
    if (picture.simulated) throw new Error('The picture could not be made. Check the picture choice on the AI settings page.');
    const option = { path: picture.path, dimensions: picture.dimensions, fileSize: picture.fileSize, generatedWith: 'AI', words: wording };
    await saveAssets(db, bundle.id, assets => ({ ...assets, thumbnailOptions: [...options, option] }));
  }
}

// Makes one of the options the video's thumbnail, here and in a waiting schedule.
async function chooseOption({ db, bundle, index }) {
  const option = bundle.assets.thumbnailOptions?.[index];
  if (!option) throw new Error('That thumbnail no longer exists');
  const entry = bundle.schedule;
  if (['uploading', 'reconciliation_required'].includes(entry?.status)) {
    throw new Error('The video is being uploaded. Try again in a few minutes.');
  }
  await saveAssets(db, bundle.id, assets => ({ ...assets, thumbnail: { ...assets.thumbnail, ...option } }));
  if (entry) {
    entry.metadata = { ...entry.metadata, thumbnail: { ...entry.metadata?.thumbnail, ...option } };
    await db.updateScheduleEntry(entry);
  }
  return option;
}

// Removes a thumbnail that is not in use, and its file when nothing else points at it.
async function deleteOption({ db, bundle, index }) {
  const options = bundle.assets.thumbnailOptions || [];
  const option = options[index];
  if (!option) throw new Error('That thumbnail no longer exists');
  const inUse = [bundle.assets.thumbnail?.path, bundle.schedule?.metadata?.thumbnail?.path];
  if (inUse.includes(option.path)) throw new Error('This thumbnail is in use. Choose another one first.');
  await saveAssets(db, bundle.id, assets => ({
    ...assets,
    thumbnailOptions: (assets.thumbnailOptions || []).filter(item => item.path !== option.path)
  }));
  const folder = path.resolve(__dirname, '..', 'uploads', 'thumbnails');
  const file = path.resolve(option.path);
  const shared = bundle.assets.thumbnail?.originalPath === option.path || bundle.assets.thumbnail?.optimizedPath === option.path;
  if (file.startsWith(folder + path.sep) && !shared) await fs.unlink(file).catch(() => {});
}

module.exports = { createOptions, chooseOption, deleteOption };
