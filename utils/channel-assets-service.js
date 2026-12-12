const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { CharactersService } = require('./characters-service');

// The sizes YouTube recommends for a channel page.
const ART_KINDS = {
  avatar: {
    width: 800,
    height: 800,
    aspectRatio: '1:1',
    extension: 'png',
    layout: 'A square YouTube profile picture. One subject, head and shoulders, centred and filling the frame, on a simple bright background. It is shown as a small circle, so keep the corners empty and the shapes clear.'
  },
  banner: {
    width: 2560,
    height: 1440,
    aspectRatio: '16:9',
    imageSize: '2K',
    extension: 'jpg',
    layout: 'Wide YouTube channel banner artwork, 16:9. Computers and phones show only a thin strip across the middle, from 36% to 64% of the height, and cut off the rest. Compose a distant wide view and put every face and everything that matters inside that strip: the subject is small, no taller than a quarter of the picture, sitting right of centre. Keep the strip left of centre calm for a title. Above and below the strip is only background running to every edge.'
  },
  watermark: {
    width: 150,
    height: 150,
    aspectRatio: '1:1',
    extension: 'png',
    round: true,
    layout: 'A square badge used as a YouTube video watermark, seen no bigger than a fingertip. One very simple subject, such as a single face or symbol, very large in the centre, with bold shapes, strong contrast and one flat bright background colour. No small details. The background colour fills the whole square to all four edges: draw no circle, ring, border or frame. The corners are trimmed later, so keep the subject away from them.'
  }
};

const ART_ID = /^(avatar|banner|watermark)-(\d{13})-[0-9a-f]{6}$/;
const DESCRIPTION_LIMIT = 1000;
const KEYWORDS_LIMIT = 500;

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function profileLines(profile = {}) {
  return [
    ['Channel name', profile.channel_name],
    ['Goal', profile.goal],
    ['Audience', profile.target_audience],
    ['Voice', profile.brand_voice],
    ['Visual style', profile.visual_style]
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
}

function tidyDescription(value) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, DESCRIPTION_LIMIT);
}

// Keeps whole keywords only, without repeats, inside YouTube's total length.
function tidyKeywords(value) {
  const seen = new Set();
  const kept = [];
  let length = 0;
  for (const part of String(value || '').split(/[,\n]/)) {
    const keyword = part.replace(/[<>"#]/g, '').replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    const added = keyword.length + (kept.length ? 2 : 0);
    if (length + added > KEYWORDS_LIMIT) continue;
    seen.add(keyword.toLowerCase());
    kept.push(keyword);
    length += added;
  }
  return kept.join(', ');
}

class ChannelAssetsService {
  constructor(db, directory) {
    this.db = db;
    this.directory = directory;
  }

  async listArt() {
    const names = await fs.readdir(this.directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names
      .map(name => {
        const id = path.parse(name).name;
        const match = ART_ID.exec(id);
        if (!match || name !== `${id}.${ART_KINDS[match[1]].extension}`) return null;
        return { id, kind: match[1], createdAt: new Date(Number(match[2])).toISOString() };
      })
      .filter(Boolean)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  artPath(id) {
    const match = ART_ID.exec(String(id));
    if (!match) throw fail('Picture not found', 404);
    return path.join(this.directory, `${id}.${ART_KINDS[match[1]].extension}`);
  }

  async deleteArt(id) {
    await fs.unlink(this.artPath(id)).catch(error => {
      if (error.code === 'ENOENT') throw fail('Picture not found', 404);
      throw error;
    });
  }

  artPrompt(profile, kind, notes) {
    return [
      ART_KINDS[kind].layout,
      'It is artwork for this channel:',
      profileLines(profile),
      notes ? `What it should show: ${notes}` : '',
      'Absolutely no text, letters, logos or watermarks.'
    ].filter(Boolean).join('\n');
  }

  async generateArt(generator, kind, notes = '') {
    if (!Object.hasOwn(ART_KINDS, kind)) throw fail('Choose which picture to make');
    const spec = ART_KINDS[kind];
    const profile = await this.db.getChannelProfile() || {};
    const id = `${kind}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const rawPath = path.join(this.directory, `raw-${id}.png`);
    const characters = new CharactersService(this.db, this.directory);
    const main = (await characters.all()).find(item => item.role === 'main');
    const reference = main ? await fs.readFile(characters.imagePath(main.id)).catch(() => null) : null;

    await fs.mkdir(this.directory, { recursive: true });
    try {
      await generator.generateImage(
        [
          this.artPrompt(profile, kind, String(notes || '').trim().slice(0, 300)),
          main ? `The subject is the channel character ${main.name}${reference ? ', exactly as in the attached image' : ''}: ${main.description}` : ''
        ].filter(Boolean).join('\n'),
        rawPath,
        { aspectRatio: spec.aspectRatio, imageSize: spec.imageSize, referenceImage: reference }
      );
      await this.saveArt(rawPath, id);
    } finally {
      await fs.rm(rawPath, { force: true });
    }
    return { id, kind };
  }

  // Crops a picture to the exact size YouTube asks for.
  async saveArt(sourcePath, id) {
    const spec = ART_KINDS[ART_ID.exec(id)[1]];
    let image = sharp(await fs.readFile(sourcePath)).resize(spec.width, spec.height, { fit: 'cover' });
    if (spec.round) {
      const radius = spec.width / 2;
      const mask = Buffer.from(`<svg width="${spec.width}" height="${spec.height}"><circle cx="${radius}" cy="${radius}" r="${radius}"/></svg>`);
      image = image.ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]);
    }
    image = spec.extension === 'jpg' ? image.jpeg({ quality: 90 }) : image.png();
    await image.toFile(this.artPath(id));
  }

  async getAbout() {
    return {
      description: await this.db.getSetting('channel_description') || '',
      keywords: await this.db.getSetting('channel_keywords') || ''
    };
  }

  async saveAbout({ description, keywords }) {
    if (description !== undefined) {
      await this.db.setSetting('channel_description', tidyDescription(description));
    }
    if (keywords !== undefined) {
      await this.db.setSetting('channel_keywords', tidyKeywords(keywords));
    }
    return this.getAbout();
  }

  async writeAbout(textService, field, notes = '') {
    if (!['description', 'keywords'].includes(field)) throw fail('Choose what to write');
    const profile = await this.db.getChannelProfile() || {};
    const task = field === 'description'
      ? `Write the description for this YouTube channel's About page. Under ${DESCRIPTION_LIMIT} characters, plain text, two or three short paragraphs, written to the viewer. Invent nothing: no upload days, awards, figures, links, email addresses or credentials unless given below. No hashtags or lists of keywords. Reply with the description only.`
      : `List channel keywords for this YouTube channel: 10 to 20 short phrases a viewer would search for, under ${KEYWORDS_LIMIT} characters in total. No hashtags, no names of other channels or creators. Reply with one line of comma-separated keywords only.`;
    const about = String(notes || '').trim().slice(0, 300);
    const text = await textService.generateText(
      [task, '', profileLines(profile), about ? `The creator adds: ${about}` : ''].filter(Boolean).join('\n'),
      { maxTokens: 1500, temperature: 0.7 }
    );
    const written = field === 'description' ? tidyDescription(text) : tidyKeywords(text);
    if (!written) throw fail(`No ${field} came back. Try again.`, 502);
    return this.saveAbout({ [field]: written });
  }
}

module.exports = {
  ChannelAssetsService,
  ART_KINDS,
  DESCRIPTION_LIMIT,
  KEYWORDS_LIMIT,
  tidyKeywords
};
