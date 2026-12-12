// Videos for a channel that has its own character: one picture every few seconds,
// each showing what is being said, with the same character throughout.
const fs = require('fs').promises;
const path = require('path');
const { runFFmpeg, getMediaDuration } = require('./ffmpeg');
const { scriptScenes } = require('./scene-repair-service');
const { CharactersService } = require('./characters-service');

// About eight seconds of narration.
const BEAT_WORDS = 22;
// Narration is made in pieces this long, so a long script is never cut off.
const NARRATION_CHARS = 1200;
const PICTURES_AT_ONCE = 4;
const FPS = 30;
// The video types: pictures only, a moving start, or every picture animated.
const VIDEO_TYPES = ['still', 'opening', 'animated'];
const OPENING_SECONDS = 30;
const CLIPS_AT_ONCE = 3;

const wordCount = text => String(text).split(/\s+/).filter(Boolean).length;

function characterDirectory(dataRoot) {
  return path.join(dataRoot, 'channel-assets');
}

// The main character with the supporting cast, or null when the channel has no
// main character, which leaves videos as they were.
async function loadCharacter(db, dataRoot) {
  const service = new CharactersService(db, characterDirectory(dataRoot));
  const list = await service.all();
  const withImage = async item => ({
    name: item.name,
    description: item.description,
    image: await fs.readFile(service.imagePath(item.id)).catch(() => null)
  });
  const main = list.find(item => item.role === 'main');
  if (!main) return null;
  return { ...await withImage(main), cast: await Promise.all(list.filter(item => item.role === 'cast').map(withImage)) };
}

function splitIntoBeats(script) {
  const beats = [];
  for (const scene of scriptScenes(script)) {
    const text = String(scene.scriptText || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const sentences = text.match(/[^.!?]+(?:[.!?]+["'”’)]*|$)/g) || [text];
    let current = '';
    for (const sentence of sentences.map(part => part.trim()).filter(Boolean)) {
      if (current && wordCount(current) + wordCount(sentence) > BEAT_WORDS * 1.3) {
        beats.push({ label: scene.label, text: current });
        current = '';
      }
      current = current ? `${current} ${sentence}` : sentence;
      if (wordCount(current) >= BEAT_WORDS) {
        beats.push({ label: scene.label, text: current });
        current = '';
      }
    }
    if (current) beats.push({ label: scene.label, text: current });
  }
  return beats;
}

// Narration lines alone make poor picture prompts ("She is $8 short"), so the
// writer is asked to say what each picture should show.
async function describeBeats(textService, beats, title, character, logger) {
  const shown = beats.map(beat => beat.text);
  if (!textService?.isAvailable()) return shown;
  for (let start = 0; start < beats.length; start += 25) {
    const batch = beats.slice(start, start + 25);
    const prompt = `You are planning the pictures for a narrated video called "${title}".
${character.description ? `The main character${character.name ? `, ${character.name}` : ''}, who is "you" in the narration: ${character.description}\n` : ''}${character.cast?.length ? `Other recurring characters, to be named in a description whenever they appear: ${character.cast.map(item => `${item.name} (${item.description})`).join('; ')}\n` : ''}For each numbered line, describe one still picture showing that moment: who is in it, what they are doing, their expression, the place and the important object. Keep other recurring people and places looking the same every time by repeating their appearance. At most 45 words each. No text, letters or numbers in the picture.
Return only a JSON array of ${batch.length} strings, in order.

Story so far: ${beats.slice(Math.max(0, start - 8), start).map(beat => beat.text).join(' ') || '(start)'}

${batch.map((beat, index) => `${index + 1}. ${beat.text}`).join('\n')}`;
    try {
      const reply = await textService.generateText(prompt, { maxTokens: 4000, temperature: 0.6 });
      const list = JSON.parse(String(reply).slice(String(reply).indexOf('['), String(reply).lastIndexOf(']') + 1));
      batch.forEach((_beat, index) => {
        if (typeof list[index] === 'string' && list[index].trim()) shown[start + index] = list[index].trim();
      });
    } catch (error) {
      logger?.warn(`Picture descriptions failed, using the narration itself: ${error.message}`);
    }
  }
  return shown;
}

// Only the characters in the moment are attached, or every picture fills up with all of them.
function picturePrompt(description, character, visualStyle, narration = '') {
  const moment = `${description} ${narration}`;
  const present = (character.cast || []).filter(item =>
    new RegExp(`\\b${item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(moment));
  const shown = [character, ...present].filter(item => item.image);
  const attached = shown.map((item, index) => `Attached image ${index + 1} is ${item.name || 'the main character'}.`);
  return {
    references: shown.map(item => item.image),
    prompt: [
      shown.length ? `${attached.join(' ')} Draw exactly the same characters: same head, hair, face, colours and clothes, only the pose, expression and age may change.` : '',
      character.description ? `Main character: ${character.description}` : '',
      ...present.map(item => `${item.name}: ${item.description}`),
      `Scene: ${description}`,
      visualStyle ? `Art style: ${visualStyle}` : '',
      'One clear 16:9 cartoon illustration filling the whole frame. No text, captions, letters or watermarks.'
    ].filter(Boolean).join('\n')
  };
}

// A picture that fails repeats the one before it, so one refusal does not lose the video.
async function makePictures(generator, prompts, directory, logger) {
  await fs.mkdir(directory, { recursive: true });
  const files = prompts.map((_prompt, index) => path.join(directory, `picture_${String(index).padStart(3, '0')}.png`));
  const made = new Array(prompts.length).fill(null);
  const make = async index => {
    if (await fs.stat(files[index]).then(stat => stat.size > 0).catch(() => false)) {
      made[index] = files[index];
      return;
    }
    const { prompt, references } = prompts[index];
    const options = { aspectRatio: '16:9', referenceImages: references };
    try {
      await generator.generateImage(prompt, files[index], options)
        .catch(() => generator.generateImage(prompt, files[index], options));
      made[index] = files[index];
    } catch (error) {
      // Nothing to fall back on: stop before paying for anything else.
      if (index === 0) throw error;
      logger?.warn(`Picture ${index + 1} failed: ${error.message}`);
    }
  };

  await make(0);
  let next = 1;
  await Promise.all(Array.from({ length: PICTURES_AT_ONCE }, async () => {
    while (next < prompts.length) await make(next++);
  }));
  const failed = made.filter(file => !file).length;
  if (failed > prompts.length / 4) throw new Error(`${failed} of ${prompts.length} pictures failed`);
  return made.map((file, index) => file || made.slice(0, index).reverse().find(Boolean));
}

// Makes the narration in pieces and gives every beat its share of the real length.
async function narrate(generator, beats, audioPath, measure = getMediaDuration) {
  const chunks = [];
  for (const beat of beats) {
    const last = chunks.at(-1);
    if (last && last.text.length + beat.text.length < NARRATION_CHARS) {
      last.text += ` ${beat.text}`;
      last.beats.push(beat);
    } else chunks.push({ text: beat.text, beats: [beat] });
  }

  const parts = [];
  try {
    for (const [index, chunk] of chunks.entries()) {
      const partPath = audioPath.replace(/\.mp3$/i, `_part${index}.mp3`);
      const made = await generator.generateTTSAudio(chunk.text, partPath);
      if (generator.lastNarrationResult?.simulated || !await generator.isUsableAudioFile(made)) {
        return made;
      }
      parts.push(made);
      const seconds = await measure(made);
      const words = chunk.beats.reduce((total, beat) => total + wordCount(beat.text), 0);
      for (const beat of chunk.beats) beat.duration = seconds * (wordCount(beat.text) / words);
    }
    const inputs = parts.flatMap(part => ['-i', part]);
    const filter = `${parts.map((_part, index) => `[${index}:a]`).join('')}concat=n=${parts.length}:v=0:a=1[a]`;
    await runFFmpeg(['-y', ...inputs, '-filter_complex', filter, '-map', '[a]', audioPath]);
    generator.lastNarrationResult = { ...generator.lastNarrationResult, path: audioPath };
    return audioPath;
  } finally {
    await Promise.all(parts.map(part => fs.rm(part, { force: true })));
  }
}

// The video model makes clips of a few seconds only.
const clipSeconds = duration => Math.min(10, Math.max(3, Math.ceil(duration)));

// Turns pictures into moving clips. A clip that fails leaves its still picture in place.
async function animateBeats(generator, beats, videoType, directory, logger, onMade) {
  let start = 0;
  const wanted = beats.filter(beat => {
    const opening = start < OPENING_SECONDS;
    start += beat.duration;
    return videoType === 'animated' || (videoType === 'opening' && opening);
  });
  const result = { requested: wanted.length, made: 0, error: null };
  if (!wanted.length) return result;
  await fs.mkdir(directory, { recursive: true });

  const animate = async beat => {
    const file = path.join(directory, beat.clipName || `motion_${String(beats.indexOf(beat)).padStart(3, '0')}.mp4`);
    if (!await fs.stat(file).then(stat => stat.size > 0).catch(() => false)) {
      const prompt = [
        'Animate this illustration as smooth 2D cartoon animation. Keep the characters, art style and setting exactly as drawn.',
        `What happens: ${beat.prompt || beat.text}`,
        'The characters move naturally, blink and react, with a gentle camera move. One continuous shot. No speech, no music, no new text.'
      ].join('\n');
      const seconds = clipSeconds(beat.duration);
      await generator.animateImage(prompt, beat.imagePath, file, seconds);
    }
    beat.videoPath = file;
    result.made += 1;
    onMade?.(result.made);
  };
  // Once the day's clips are used up, further requests can only fail.
  let dailyLimitReached = false;
  const attempt = async beat => {
    if (dailyLimitReached) return false;
    try {
      await animate(beat).catch(error => {
        if (/per day/i.test(error.message)) throw error;
        return animate(beat);
      });
      return true;
    } catch (error) {
      result.error = error.message;
      dailyLimitReached = /per day/i.test(error.message);
      logger?.warn(`Animation failed, keeping the still picture: ${error.message}`);
      return false;
    }
  };

  // If the first clip cannot be made (no paid access, for one), the rest will not be either.
  if (!await attempt(wanted[0])) return result;
  let next = 1;
  await Promise.all(Array.from({ length: CLIPS_AT_ONCE }, async () => {
    while (next < wanted.length) await attempt(wanted[next++]);
  }));
  return result;
}

// Subtitles drawn into a wide video: the options addAudioToVideo needs to burn them in.
async function burnedCaptionOptions(db, scenes, basePath, requestedStyle, requested = null) {
  // A choice for this video wins over the setting; subtitles are on unless switched off.
  const setting = (await db.getSetting?.('burn_main_captions')) || 'on';
  if ((requested || setting) === 'off') return {};
  const { writeCaptionArtifacts, isValidCaptionStyle } = require('./kinetic-captions-service');
  const stored = (await db.getSetting?.('default_caption_style')) || null;
  const styleId = [requestedStyle, stored].find(style => isValidCaptionStyle(style)) || 'clean-bottom';
  const total = scenes.reduce((sum, scene) => sum + Number(scene.duration || 0), 0);
  const artifacts = await writeCaptionArtifacts(scenes, total, basePath, { styleId, width: 1920, height: 1080 });
  return {
    burnCaptions: true, captionsPath: artifacts.burnPath, captionStyle: styleId,
    // The usual position suits tall Shorts. A wide video keeps its words near the bottom edge.
    captionLayout: { fontSize: 15, marginV: 12 }
  };
}

async function renderVideo(generator, beats, audioPath, outputPath, options = {}) {
  const work = `${outputPath}.parts`;
  await fs.mkdir(work, { recursive: true });
  try {
    // One short clip per picture keeps the FFmpeg command small however long the video is.
    const clips = [];
    let start = 0;
    for (const [index, beat] of beats.entries()) {
      const end = start + beat.duration;
      const frames = Math.max(1, Math.round(end * FPS) - Math.round(start * FPS));
      start = end;
      const clip = path.join(work, `clip_${String(index).padStart(3, '0')}.mp4`);
      // A moving clip shorter than its narration holds its last frame. Its own sound is dropped.
      const filter = beat.videoPath
        ? `[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=${FPS},tpad=stop_mode=clone:stop_duration=${Math.ceil(frames / FPS)},setsar=1,format=yuv420p[s0]`
        : options.motionEffect === 'static'
        ? `[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,loop=loop=${frames}:size=1,fps=${FPS},format=yuv420p[s0]`
        : generator.buildKenBurnsFilter(0, frames, 1920, 1080, index);
      await runFFmpeg(['-y', '-i', beat.videoPath || beat.imagePath, '-filter_complex', filter, '-map', '[s0]',
        '-frames:v', String(frames), '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', clip]);
      clips.push(clip);
    }
    const list = path.join(work, 'clips.txt');
    await fs.writeFile(list, clips.map(clip => `file '${path.basename(clip)}'`).join('\n'));
    const silent = path.join(work, 'silent.mp4');
    await runFFmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', silent]);
    await generator.addAudioToVideo(silent, audioPath, outputPath, options);
    return outputPath;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

module.exports = {
  characterDirectory,
  loadCharacter,
  splitIntoBeats,
  describeBeats,
  picturePrompt,
  makePictures,
  narrate,
  animateBeats,
  clipSeconds,
  OPENING_SECONDS,
  renderVideo,
  burnedCaptionOptions,
  VIDEO_TYPES
};
