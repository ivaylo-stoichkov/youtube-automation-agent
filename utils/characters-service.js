// The recurring characters of a channel. The main one is "you" in the stories;
// the supporting cast play the other people when a story calls for them.
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const ROLES = ['main', 'cast', 'off'];
const LIMITS = { characters: 12, name: 30, description: 600, pictures: 4, poses: 12, pose: 120 };
const ID = /^[0-9a-f]{12}$/;
const SETTING = 'channel_characters';
// The single character saved before there could be several.
const OLD_SETTING = 'channel_character';

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const clean = (value, max) => String(value || '').replace(/[<>]/g, '').trim().slice(0, max);

async function readList(db) {
  try {
    const list = JSON.parse(await db.getSetting?.(SETTING) || 'null');
    return Array.isArray(list) ? list.filter(item => ID.test(item.id)) : null;
  } catch (_error) {
    return null;
  }
}

class CharactersService {
  constructor(db, directory) {
    this.db = db;
    this.directory = directory;
  }

  imagePath(id) {
    if (!ID.test(String(id))) throw fail('Character not found', 404);
    return path.join(this.directory, 'characters', `${id}.png`);
  }

  async all() {
    const list = await readList(this.db);
    if (list) return list;
    const description = clean(await this.db.getSetting?.(OLD_SETTING), LIMITS.description);
    if (!description) return [];
    const first = description.split(',')[0].trim();
    const migrated = [{
      id: crypto.randomBytes(6).toString('hex'),
      name: first.length <= LIMITS.name ? first : 'Main character',
      description,
      role: 'main'
    }];
    await fs.mkdir(path.join(this.directory, 'characters'), { recursive: true });
    await fs.copyFile(path.join(this.directory, 'character.png'), this.imagePath(migrated[0].id)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await this.save(migrated);
    return migrated;
  }

  posePath(id, poseId) {
    if (!ID.test(String(poseId))) throw fail('Pose not found', 404);
    return this.imagePath(id).replace(/\.png$/, `-${poseId}.png`);
  }

  // The same character in another position, drawn from its main picture.
  async addPose(id, label, generator) {
    const { character } = await this.find(id);
    const pose = { id: crypto.randomBytes(6).toString('hex'), label: clean(label, LIMITS.pose) };
    if (!pose.label) throw fail('Choose or describe a pose');
    if ((character.poses || []).length >= LIMITS.poses) throw fail(`A character can have ${LIMITS.poses} poses`);
    const reference = await fs.readFile(this.imagePath(id)).catch(() => {
      throw fail('Draw or add the main picture first');
    });
    const profile = await this.db.getChannelProfile() || {};
    const rawPath = this.posePath(id, pose.id).replace(/\.png$/, '-raw.png');
    try {
      await generator.generateImage([
        'Draw exactly the same character as in the attached picture: same head, hair, face, colours, clothes and art style. Only the pose, expression and camera angle change.',
        `Pose: ${pose.label}`,
        character.description ? `Character: ${character.description}` : '',
        profile.visual_style ? `Art style: ${profile.visual_style}` : '',
        'One single character, whole body in frame, centred on a plain white background. No text, letters, logos or watermarks.'
      ].filter(Boolean).join('\n'), rawPath, { aspectRatio: '1:1', referenceImages: [reference] });
      await sharp(await fs.readFile(rawPath)).resize(1024, 1024, { fit: 'inside' }).png().toFile(this.posePath(id, pose.id));
    } finally {
      await fs.rm(rawPath, { force: true });
    }
    // Read again: drawing takes a while and another change may have been saved.
    const { list, character: latest } = await this.find(id);
    latest.poses = [...(latest.poses || []), pose];
    await this.save(list);
    return pose;
  }

  async removePose(id, poseId) {
    const { list, character } = await this.find(id);
    if (!(character.poses || []).some(pose => pose.id === poseId)) throw fail('Pose not found', 404);
    character.poses = character.poses.filter(pose => pose.id !== poseId);
    await this.save(list);
    await fs.rm(this.posePath(id, poseId), { force: true });
  }

  async save(list) {
    await this.db.setSetting(SETTING, JSON.stringify(list));
    await this.db.setSetting(OLD_SETTING, '');
  }

  async list() {
    return Promise.all((await this.all()).map(async character => {
      const stats = await fs.stat(this.imagePath(character.id)).catch(() => null);
      return { ...character, imageVersion: stats ? Math.round(stats.mtimeMs) : null };
    }));
  }

  async find(id) {
    const list = await this.all();
    const character = list.find(item => item.id === id);
    if (!character) throw fail('Character not found', 404);
    return { list, character };
  }

  // The first character becomes the main one; `pictures` are the creator's own.
  async create({ name, description, pictures = [], keep = false }, generator) {
    const list = await this.all();
    if (list.length >= LIMITS.characters) throw fail(`A channel can have ${LIMITS.characters} characters`);
    const character = {
      id: crypto.randomBytes(6).toString('hex'),
      name: clean(name, LIMITS.name),
      description: clean(description, LIMITS.description),
      role: list.some(item => item.role === 'main') ? 'cast' : 'main'
    };
    if (!character.name) throw fail('Name the character');
    if (list.some(item => item.name.toLowerCase() === character.name.toLowerCase())) {
      throw fail('There is already a character with that name');
    }
    const uploads = await this.readUploads(pictures);
    if (!uploads.length && !character.description) throw fail('Describe the character or add a picture');

    await fs.mkdir(path.join(this.directory, 'characters'), { recursive: true });
    if (keep) {
      if (uploads.length !== 1) throw fail('Choose one picture to use as it is');
      await fs.writeFile(this.imagePath(character.id), uploads[0]);
    } else {
      await this.render(character, generator, uploads);
    }
    // Read again: drawing takes a while and another change may have been saved.
    await this.save([...await this.all(), character]);
    return character;
  }

  async readUploads(pictures) {
    if (!Array.isArray(pictures)) return [];
    if (pictures.length > LIMITS.pictures) throw fail(`Use up to ${LIMITS.pictures} pictures`);
    return Promise.all(pictures.map(async data => {
      try {
        return await sharp(Buffer.from(String(data), 'base64'))
          .rotate()
          .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer();
      } catch (_error) {
        throw fail('That file is not a picture that can be read');
      }
    }));
  }

  // Draws the reference that every later picture of the character is made from.
  async render(character, generator, uploads = []) {
    const profile = await this.db.getChannelProfile() || {};
    const rawPath = path.join(this.directory, 'characters', `raw-${character.id}.png`);
    try {
      await generator.generateImage([
        'A character reference sheet with one single character: full body, standing, facing the viewer, friendly neutral expression, centred on a plain white background.',
        uploads.length ? 'Base the character on the attached pictures, redrawn as a clean illustrated character.' : '',
        character.description ? `Character: ${character.description}` : '',
        profile.visual_style ? `Art style: ${profile.visual_style}` : '',
        'No text, letters, logos or watermarks.'
      ].filter(Boolean).join('\n'), rawPath, { aspectRatio: '1:1', referenceImages: uploads });
      await sharp(await fs.readFile(rawPath)).resize(1024, 1024, { fit: 'inside' }).png().toFile(this.imagePath(character.id));
    } finally {
      await fs.rm(rawPath, { force: true });
    }
  }

  async redraw(id, generator) {
    const { character } = await this.find(id);
    if (!character.description) throw fail('Describe the character first');
    await fs.mkdir(path.join(this.directory, 'characters'), { recursive: true });
    await this.render(character, generator);
    return character;
  }

  async update(id, changes = {}) {
    const { list, character } = await this.find(id);
    if (changes.name !== undefined) {
      const name = clean(changes.name, LIMITS.name);
      if (!name) throw fail('Name the character');
      if (list.some(item => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
        throw fail('There is already a character with that name');
      }
      character.name = name;
    }
    if (changes.description !== undefined) character.description = clean(changes.description, LIMITS.description);
    if (changes.role !== undefined) {
      if (!ROLES.includes(changes.role)) throw fail('Choose main, cast or not used');
      if (changes.role === 'main') {
        for (const item of list) if (item.role === 'main') item.role = 'cast';
      }
      character.role = changes.role;
    }
    await this.save(list);
    return character;
  }

  async remove(id) {
    const { list, character } = await this.find(id);
    const rest = list.filter(item => item.id !== id);
    if (character.role === 'main') {
      const next = rest.find(item => item.role === 'cast');
      if (next) next.role = 'main';
    }
    await this.save(rest);
    for (const pose of character.poses || []) await fs.rm(this.posePath(id, pose.id), { force: true });
    await fs.rm(this.imagePath(id), { force: true });
  }

  async describe(writer, name, description) {
    const profile = await this.db.getChannelProfile() || {};
    const text = await writer.generateText([
      'Describe how one recurring cartoon character looks, so an illustrator draws it the same way every time.',
      `Name: ${clean(name, LIMITS.name) || 'not chosen'}`,
      description ? `Keep everything the creator said: ${clean(description, LIMITS.description)}` : '',
      profile.goal ? `The channel: ${profile.goal}` : '',
      profile.visual_style ? `Art style: ${profile.visual_style}` : '',
      'Invent an original character, not one from any film, game, book or channel. Head, hair, eyes, body, colours and the clothes it always wears. At most 70 words. Reply with the description only.'
    ].filter(Boolean).join('\n'), { maxTokens: 1500, temperature: 0.8 });
    const written = clean(text, LIMITS.description);
    if (!written) throw fail('No description came back. Try again.', 502);
    return written;
  }
}

// Who appears in videos, without their pictures: enough for the script writer.
async function activeCharacters(db) {
  const list = await readList(db);
  if (!list) {
    const description = clean(await db.getSetting?.(OLD_SETTING), LIMITS.description);
    return { main: description ? { name: '', description } : null, cast: [] };
  }
  return {
    main: list.find(item => item.role === 'main') || null,
    cast: list.filter(item => item.role === 'cast')
  };
}

module.exports = { CharactersService, activeCharacters, ROLES, LIMITS };
