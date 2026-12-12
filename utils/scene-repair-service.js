const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const sharp = require('sharp');
const { getMediaDuration, runFFmpeg } = require('./ffmpeg');
const { ProvenanceService } = require('./provenance-service');
const spend = require('./spend');
// Loaded when first used: character-story also reads from this file.
const story = () => require('./character-story');

const VIDEO_EXTENSIONS = new Set(['.mp4']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function textFromSection(section = {}) {
  if (typeof section.content === 'string') return /\[[^\]]*\]/.test(section.content) ? '' : section.content;
  if (Array.isArray(section.content)) return section.content.filter(item => typeof item === 'string' && !/\[[^\]]*\]/.test(item)).join(' ');
  if (Array.isArray(section.items)) return section.items.map(item => `${item.title || ''}. ${item.description || ''}`).join(' ');
  if (Array.isArray(section.steps)) return section.steps.map(item => `${item.title || ''}. ${item.description || ''}`).join(' ');
  return '';
}

function scriptScenes(script = {}) {
  const scenes = [];
  if (script.hook?.text || script.title) {
    scenes.push({
      label: 'Hook',
      scriptText: script.hook?.text || script.title,
      prompt: `${script.hook?.text || script.title}. Cinematic opening shot, clear subject, intentional camera movement, no captions or on-screen text.`
    });
  }
  if (script.introduction) {
    const scriptText = [
      script.introduction.greeting,
      script.introduction.topicIntro,
      script.introduction.valueProposition,
      script.introduction.credibility
    ].filter(Boolean).join(' ');
    if (scriptText) scenes.push({
      label: 'Introduction', scriptText,
      prompt: `${scriptText}. Establishing visual, clear subject, coherent lighting, no captions or on-screen text.`
    });
  }
  for (const [index, section] of (script.mainContent?.sections || []).entries()) {
    const scriptText = textFromSection(section);
    scenes.push({
      label: section.title || `Scene ${index + 1}`,
      scriptText,
      prompt: `${section.title || ''}. ${scriptText}`.trim() + '. Cinematic explanatory B-roll, natural motion, coherent lighting, no captions or on-screen text.'
    });
  }
  if (script.conclusion) {
    const scriptText = [...(script.conclusion.recap || []), script.conclusion.finalThought].filter(Boolean).join(' ');
    if (scriptText) scenes.push({
      label: 'Conclusion', scriptText,
      prompt: `${scriptText}. Memorable cinematic closing shot, no captions or on-screen text.`
    });
  }
  if (script.callToAction) {
    const cta = script.callToAction;
    const scriptText = [cta.subscribe, cta.like, cta.comment, cta.nextVideo]
      .filter(value => typeof value === 'string').join(' ');
    if (scriptText) scenes.push({
      label: 'Call to action', scriptText,
      prompt: `${scriptText}. Clean closing visual with open composition, no captions or on-screen text.`
    });
  }
  return scenes.length ? scenes : [{ label: script.title || 'Video', scriptText: script.fullScript || '', prompt: script.title || 'Video scene' }];
}

function durationSeconds(value, fallback = 60) {
  if (Number.isFinite(Number(value))) return Math.max(1, Number(value));
  const parts = String(value || '').split(':').map(Number);
  if (parts.length === 2 && parts.every(Number.isFinite)) return Math.max(1, parts[0] * 60 + parts[1]);
  if (parts.length === 3 && parts.every(Number.isFinite)) return Math.max(1, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return fallback;
}

function buildInitialSceneManifest(production = {}, providerResult = {}) {
  // Character videos already have a picture and a measured length for each few sentences.
  const beats = production.assets?.video?.beats;
  const blueprints = beats?.length
    ? beats.map(beat => ({ label: beat.label, scriptText: beat.text, prompt: beat.prompt || beat.text }))
    : scriptScenes(production.script || {});
  const totalDuration = durationSeconds(production.estimatedDuration || production.assets?.finalVideo?.duration, Math.max(30, blueprints.length * 8));
  const wordCounts = blueprints.map(scene => Math.max(8, scene.scriptText.trim().split(/\s+/).filter(Boolean).length));
  const totalWords = wordCounts.reduce((sum, count) => sum + count, 0);
  const generated = providerResult.scenes || [];
  const visualAssets = (production.assets?.video?.visualAssets || []).filter(Boolean);
  const audio = production.assets?.audio || {};
  const narrationStatus = audio.intentionalSilence === true
    ? 'intentional_silence'
    : audio.simulated || audio.status === 'unavailable' ? 'unavailable' : 'current';

  return blueprints.map((scene, position) => {
    const generatedScene = generated.find(item => String(item.label || '').toLowerCase() === scene.label.toLowerCase()) || generated[position];
    const imagePath = beats?.[position]?.imagePath || visualAssets[position % Math.max(1, visualAssets.length)] || null;
    const motionPath = beats?.[position]?.videoPath || null;
    const assetPath = motionPath || generatedScene?.path || imagePath;
    const assetType = motionPath || generatedScene?.path ? 'video' : imagePath ? 'image' : 'missing';
    const provider = motionPath ? 'gemini' : generatedScene?.provider || (assetType === 'image' ? 'image-provider' : providerResult.actualProvider || 'slideshow');
    return {
      id: `scene_${crypto.randomUUID()}`,
      position,
      ...scene,
      duration: Math.max(2, Number((beats?.[position]?.duration || (wordCounts[position] / totalWords) * totalDuration).toFixed(2))),
      assetType,
      assetOrigin: 'generated',
      assetPath,
      audioPath: null,
      narrationProvider: audio.provider || null,
      narrationModel: audio.model || null,
      narrationTaskId: audio.externalTaskId || null,
      narrationError: audio.error || null,
      narrationGeneratedAt: audio.generatedAt || null,
      narrationCost: audio.cost || {},
      provider,
      model: generatedScene?.model || providerResult.model || null,
      externalTaskId: generatedScene?.taskId || null,
      status: assetPath ? 'ready' : 'missing_asset',
      narrationStatus,
      revision: 1,
      locked: false,
      rightsConfirmed: true,
      provenanceSourceIds: [],
      containsSyntheticMedia: Boolean(motionPath) || Boolean(generatedScene?.path && !['slideshow', 'simulation'].includes(provider)),
      estimatedCost: generatedScene?.path ? { unit: 'generated_seconds', amount: generatedScene.duration || 0, pricing: 'provider-priced' } : {},
      actualCost: {}
    };
  });
}

class SceneRepairService {
  constructor(db, videoGenerator, options = {}) {
    this.db = db;
    this.videoGenerator = videoGenerator;
    this.mediaGeneration = videoGenerator?.mediaGeneration;
    this.logger = options.logger || { info() {}, warn() {}, error() {} };
    this.dataRoot = options.dataRoot || path.join(__dirname, '..', 'data');
    this.getMediaDuration = options.getMediaDuration || getMediaDuration;
    // Clips being made for finished videos, by production. Only the last run of each is kept.
    this.animationRuns = new Map();
  }

  // Scenes of an animated video that are still showing their picture.
  stillScenes(bundle) {
    const videoType = bundle.strategy?.requestedVideoType;
    if (videoType !== 'animated' && videoType !== 'opening') return [];
    let start = 0;
    return (bundle.scenes || []).filter(scene => {
      const wanted = videoType === 'animated' || start < story().OPENING_SECONDS;
      start += Number(scene.duration);
      return wanted && scene.assetType === 'image' && scene.assetOrigin === 'generated' && !scene.locked;
    });
  }

  animationStatus(bundle) {
    const run = this.animationRuns.get(bundle.id);
    const still = this.stillScenes(bundle);
    if (!still.length && !run) return null;
    const seconds = still.reduce((sum, scene) => sum + story().clipSeconds(scene.duration), 0);
    return {
      still: still.length,
      scenes: (bundle.scenes || []).length,
      cost: Number(spend.geminiVideoCost(seconds).toFixed(2)),
      running: Boolean(run?.running),
      total: run?.total || 0,
      made: run?.made || 0,
      error: run ? run.error : bundle.assets?.video?.animation?.error || null
    };
  }

  // Everything that would stop a rebuild, so that no clip is paid for when the video cannot be put together.
  async rebuildBlockers(scenes) {
    const missing = [];
    for (const scene of scenes) {
      if (!['current', 'intentional_silence'].includes(scene.narrationStatus)) {
        missing.push(`${scene.label}: narration is ${String(scene.narrationStatus || 'unavailable').replaceAll('_', ' ')}`);
      }
      if (scene.status === 'visual_stale') missing.push(`${scene.label}: visual prompt changed but the asset was not regenerated or replaced`);
      if (['generating', 'missing_asset'].includes(scene.status)) missing.push(`${scene.label}: scene status is ${scene.status.replaceAll('_', ' ')}`);
      if (!scene.assetPath || !await this.pathExists(scene.assetPath)) missing.push(`${scene.label}: visual asset is missing`);
      if (scene.assetOrigin === 'uploaded' && !scene.rightsConfirmed) missing.push(`${scene.label}: media rights are not confirmed`);
    }
    return missing;
  }

  async finishAnimation(productionId, input = {}, onFinished) {
    if (input.confirmPaid !== true) throw this.error('Confirm the paid clips before starting', 409, 'PAID_CONFIRMATION_REQUIRED');
    if (this.animationRuns.get(productionId)?.running) throw this.error('Clips are already being made for this video', 409);
    const run = { running: true, total: 0, made: 0, error: null };
    const previous = this.animationRuns.get(productionId);
    // Claimed before the first await, so a second press cannot start a second paid run.
    this.animationRuns.set(productionId, run);
    try {
      const bundle = await this.getEditableBundle(productionId);
      const still = this.stillScenes(bundle);
      if (!still.length) throw this.error('Every scene that should move already does', 409);
      const blockers = await this.rebuildBlockers(bundle.scenes);
      if (blockers.length) throw this.error(`Fix these scenes first: ${blockers.join('; ')}`, 409);
      if (!this.videoGenerator?.gemini?.interactions) throw this.error('Add a Gemini key to animate pictures', 409);
      run.total = still.length;
      const job = await this.db.getRow?.('SELECT id FROM generation_jobs WHERE production_id = ?', [productionId]);
      run.done = spend.during(job?.id || null, () => this.animateScenes(bundle, still, run))
        .then(() => onFinished?.())
        .catch(error => {
          // An FFmpeg failure carries its whole command; only its last line says what went wrong.
          run.error = String(error.message).trim().split('\n').pop().slice(0, 200);
          this.logger.warn(`Could not finish the animation: ${error.message}`);
        })
        .finally(() => { run.running = false; });
      return run;
    } catch (error) {
      if (previous) this.animationRuns.set(productionId, previous);
      else this.animationRuns.delete(productionId);
      throw error;
    }
  }

  async animateScenes(bundle, still, run) {
    const beats = still.map(scene => ({
      prompt: scene.prompt, text: scene.scriptText, duration: scene.duration,
      imagePath: scene.assetPath, clipName: `motion_${scene.id}.mp4`
    }));
    const directory = path.join(this.dataRoot, 'assets', bundle.id);
    const result = await story().animateBeats(this.videoGenerator, beats, 'animated', directory, this.logger, made => { run.made = made; });
    run.error = result.error;
    if (!result.made) return;
    for (const [index, scene] of still.entries()) {
      if (!beats[index].videoPath) continue;
      const next = await this.db.updateProductionScene(bundle.id, scene.id, {
        assetType: 'video', assetPath: beats[index].videoPath, provider: 'gemini',
        model: this.videoGenerator.geminiVideoModel?.() || null, containsSyntheticMedia: true,
        status: 'needs_rebuild', revision: scene.revision + 1
      });
      await this.db.saveProductionSceneRevision({
        productionId: bundle.id, sceneId: scene.id, action: 'animate', before: scene, after: next,
        costEvidence: { billed: true, provider: 'gemini' }
      });
    }
    await this.rebuild(bundle.id);
  }

  async ensureManifest(bundle) {
    if (bundle.scenes?.length) return bundle.scenes;
    const scenes = buildInitialSceneManifest(bundle, bundle.assets?.finalVideo?.provider || {});
    await this.initializeAudioSegments(bundle, scenes);
    return this.db.replaceProductionScenes(bundle.id, scenes);
  }

  async initializeProduction(production, providerResult = {}) {
    const scenes = buildInitialSceneManifest(production, providerResult);
    await this.initializeAudioSegments(production, scenes);
    const saved = await this.db.replaceProductionScenes(production.id, scenes);
    production.assets.sceneManifest = { count: saved.length, version: 1, updatedAt: new Date().toISOString() };
    return saved;
  }

  async initializeAudioSegments(production, scenes) {
    const audioPath = production.assets?.audio?.path;
    const audio = production.assets?.audio || {};
    if (!await this.videoGenerator?.isUsableAudioFile?.(audioPath)) {
      for (const scene of scenes) {
        scene.narrationStatus = audio.intentionalSilence === true ? 'intentional_silence' : 'unavailable';
        scene.narrationError = audio.intentionalSilence === true ? null : audio.error || 'Narration audio is unavailable';
      }
      return scenes;
    }
    const directory = path.join(this.dataRoot, 'audio', 'scenes', production.id);
    await fs.mkdir(directory, { recursive: true });
    let start = 0;
    for (const scene of scenes) {
      const output = path.join(directory, `${String(scene.position).padStart(3, '0')}_r1.mp3`);
      try {
        await runFFmpeg(['-y', '-ss', start.toFixed(2), '-t', Number(scene.duration).toFixed(2), '-i', audioPath, '-vn', '-c:a', 'libmp3lame', output]);
        scene.audioPath = output;
        scene.narrationStatus = 'current';
        scene.narrationProvider = audio.provider || null;
        scene.narrationModel = audio.model || null;
        scene.narrationTaskId = audio.externalTaskId || null;
        scene.narrationError = null;
        scene.narrationGeneratedAt = audio.generatedAt || null;
        scene.narrationCost = audio.cost || {};
      } catch (error) {
        this.logger.warn(`Could not split narration for scene ${scene.position + 1}: ${error.message}`);
        scene.audioPath = null;
        scene.narrationStatus = 'unavailable';
        scene.narrationError = `Narration segment could not be prepared: ${error.message}`;
      }
      start += Number(scene.duration);
    }
    return scenes;
  }

  async getEditableBundle(productionId) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) throw this.error('Content not found', 404);
    if (bundle.schedule || bundle.review_status === 'approved') {
      throw this.error('Scene repair is locked after content is approved or scheduled', 409);
    }
    if (!bundle.scenes?.length) {
      bundle.scenes = await this.ensureManifest(bundle);
    }
    return bundle;
  }

  async updateScene(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked && input.locked !== false) throw this.error('Unlock this scene before editing it', 409);

    const verifiedSourceIds = new Set((bundle.provenance?.sources || []).filter(source => source.status === 'verified').map(source => source.id));
    const provenanceSourceIds = input.provenanceSourceIds === undefined
      ? scene.provenanceSourceIds
      : [...new Set(this.array(input.provenanceSourceIds).filter(id => verifiedSourceIds.has(id)))];
    const scriptText = input.scriptText === undefined ? scene.scriptText : this.text(input.scriptText, 10000, 'Scene narration');
    const prompt = input.prompt === undefined ? scene.prompt : this.text(input.prompt, 2000, 'Scene prompt');
    const label = input.label === undefined ? scene.label : this.text(input.label, 120, 'Scene label');
    const duration = input.duration === undefined ? scene.duration : Number(input.duration);
    if (!Number.isFinite(duration) || duration < 2 || duration > 600) throw this.error('Scene duration must be between 2 and 600 seconds', 400);
    const scriptChanged = scriptText !== scene.scriptText;
    const promptChanged = prompt !== scene.prompt;
    const durationChanged = duration !== scene.duration;
    const next = await this.db.updateProductionScene(productionId, sceneId, {
      label, scriptText, prompt, duration, provenanceSourceIds,
      locked: input.locked === undefined ? scene.locked : input.locked === true,
      narrationStatus: scriptChanged ? 'stale' : scene.narrationStatus,
      status: promptChanged ? 'visual_stale' : scriptChanged || durationChanged ? 'needs_rebuild' : scene.status,
      revision: scriptChanged || promptChanged || durationChanged ? scene.revision + 1 : scene.revision
    });

    if (scriptChanged && input.factualChange !== false) {
      await this.markSceneClaimForReview(bundle, next, verifiedSourceIds);
    }
    await this.db.saveProductionSceneRevision({
      productionId, sceneId, action: 'edit', before: scene, after: next,
      costEvidence: { billed: false }
    });
    return next;
  }

  async markSceneClaimForReview(bundle, scene, verifiedSourceIds) {
    const provenance = bundle.provenance || { sources: [], claims: [], containsSyntheticMedia: false };
    const id = `scene_claim_${scene.id}_r${scene.revision}`;
    const sourceIds = scene.provenanceSourceIds.filter(sourceId => verifiedSourceIds.has(sourceId));
    const claims = [...(provenance.claims || []).filter(claim => !String(claim.id).startsWith(`scene_claim_${scene.id}_`)), {
      id,
      text: scene.scriptText,
      riskLevel: 'standard',
      sourceIds,
      status: sourceIds.length ? 'supported' : 'pending',
      notes: `Narration changed in ${scene.label}; review before approval.`
    }];
    await new ProvenanceService(this.db).review(bundle.id, {
      sources: provenance.sources || [], claims,
      containsSyntheticMedia: provenance.containsSyntheticMedia
    });
  }

  async reorder(productionId, orderedIds) {
    const bundle = await this.getEditableBundle(productionId);
    if (bundle.scenes.some(scene => scene.locked)) throw this.error('Unlock every scene before changing timeline order', 409);
    const before = bundle.scenes;
    const after = await this.db.reorderProductionScenes(productionId, this.array(orderedIds));
    await this.db.saveProductionSceneRevision({
      productionId, sceneId: after[0].id, action: 'reorder', before: { order: before.map(scene => scene.id) },
      after: { order: after.map(scene => scene.id) }, costEvidence: { billed: false }
    });
    return after;
  }

  async regenerateNarration(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before regenerating narration', 409);
    if (input.confirmCost !== true) {
      throw this.error('Confirm that narration regeneration may consume provider credits', 409, 'NARRATION_COST_CONFIRMATION_REQUIRED');
    }

    const before = scene;
    const outputPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `${String(scene.position).padStart(3, '0')}_r${scene.revision + 1}.mp3`);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    try {
      await this.db.updateProductionScene(productionId, sceneId, {
        narrationStatus: 'generating', narrationError: null
      });
      const generatedPath = await this.videoGenerator.generateTTSAudio(scene.scriptText, outputPath);
      const evidence = this.videoGenerator.lastNarrationResult || {};
      if (!await this.videoGenerator.isUsableAudioFile(generatedPath)) {
        throw this.error('Narration regeneration returned no usable audio; configure a live TTS provider and retry', 422, 'NARRATION_UNAVAILABLE');
      }
      const duration = await this.narrationDuration(generatedPath, scene);
      const cost = evidence.cost || {
        provider: evidence.provider || 'configured-tts', amount: null, currency: null, invoiceRequired: true
      };
      const next = await this.db.updateProductionScene(productionId, sceneId, {
        audioPath: generatedPath,
        duration,
        narrationStatus: 'current',
        narrationProvider: evidence.provider || 'configured-tts',
        narrationModel: evidence.model || null,
        narrationTaskId: evidence.externalTaskId || null,
        narrationError: null,
        narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(),
        narrationCost: cost,
        status: scene.status === 'visual_stale' ? 'visual_stale' : 'needs_rebuild',
        revision: scene.revision + 1
      });
      await this.updateProductionAudioState(bundle, {
        status: 'partial', path: null, simulated: false, intentionalSilence: false,
        error: 'Scene narration changed; rebuild the final narration mix before approval'
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate_narration', before, after: next, costEvidence: cost
      });
      return next;
    } catch (error) {
      const evidence = this.videoGenerator.lastNarrationResult || {};
      await this.db.updateProductionScene(productionId, sceneId, {
        narrationStatus: 'failed', narrationProvider: evidence.provider || scene.narrationProvider,
        narrationModel: evidence.model || scene.narrationModel, narrationTaskId: evidence.externalTaskId || null,
        narrationError: error.message, narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(),
        narrationCost: evidence.cost || scene.narrationCost || {}
      }).catch(() => {});
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate_narration', status: 'failed', before, after: {},
        costEvidence: evidence.cost || {}, error: error.message
      }).catch(() => {});
      throw error;
    }
  }

  async setSilenceOverride(productionId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const enabled = input.enabled === true;
    const reason = String(input.reason || '').trim();
    if (enabled && input.confirmed !== true) {
      throw this.error('Confirm the intentional-silence override before applying it', 409, 'SILENCE_CONFIRMATION_REQUIRED');
    }
    if (enabled && reason.length < 10) {
      throw this.error('Explain why this production is intentionally silent using at least 10 characters', 400);
    }
    const changedAt = new Date().toISOString();
    const audioChanges = enabled
      ? {
          path: null, status: 'intentional_silence', simulated: false, intentionalSilence: true,
          silenceReason: reason, silenceConfirmedAt: changedAt, provider: 'operator-override', model: null,
          externalTaskId: null, generatedAt: changedAt, cost: { billed: false }, error: null
        }
      : {
          path: null, status: 'unavailable', simulated: true, intentionalSilence: false,
          silenceReason: null, silenceConfirmedAt: null, provider: null, model: null,
          externalTaskId: null, generatedAt: changedAt, cost: { billed: false },
          error: 'Narration is required; regenerate every missing scene before approval'
        };
    await this.updateProductionAudioState(bundle, audioChanges);
    const updated = [];
    for (const scene of bundle.scenes) {
      const before = scene;
      const hasAudio = !enabled && scene.audioPath && await this.pathExists(scene.audioPath);
      const next = await this.db.updateProductionScene(productionId, scene.id, {
        audioPath: enabled ? null : scene.audioPath,
        narrationStatus: enabled ? 'intentional_silence' : hasAudio ? 'current' : 'unavailable',
        narrationProvider: enabled ? 'operator-override' : scene.narrationProvider,
        narrationModel: enabled ? null : scene.narrationModel,
        narrationTaskId: enabled ? null : scene.narrationTaskId,
        narrationError: enabled || hasAudio ? null : 'Narration is required for this scene',
        narrationGeneratedAt: changedAt,
        narrationCost: enabled ? { billed: false } : scene.narrationCost,
        status: scene.status === 'visual_stale' ? 'visual_stale' : 'needs_rebuild',
        revision: scene.revision + 1
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId: scene.id, action: enabled ? 'confirm_intentional_silence' : 'require_narration',
        before, after: next, costEvidence: { billed: false }
      });
      updated.push(next);
    }
    return { enabled, reason: enabled ? reason : null, scenes: updated };
  }

  async updateProductionAudioState(bundle, changes) {
    const assets = { ...bundle.assets, audio: { ...(bundle.assets?.audio || {}), ...changes } };
    await this.db.updateProductionData({
      id: bundle.id, status: bundle.status, assets, timeline: bundle.timeline,
      scheduledPublishTime: bundle.scheduled_publish_time, priority: bundle.priority
    });
    bundle.assets = assets;
    return assets.audio;
  }

  async regenerationEstimate(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    const settings = await this.mediaGeneration?.settings?.() || { provider: 'slideshow', order: [], clipDuration: scene.duration };
    const requestedProvider = input.provider || (scene.provider && scene.provider !== 'image-provider' ? scene.provider : settings.provider);
    const provider = this.mediaGeneration?.registry?.select(requestedProvider, settings.order, { duration: Math.min(scene.duration, settings.clipDuration || scene.duration) });
    const paid = Boolean(provider && provider.id !== 'slideshow');
    const generatedSeconds = paid ? provider.normalizeRequest({ duration: Math.min(scene.duration, settings.clipDuration || scene.duration) }).duration : 0;
    return {
      provider: provider?.id || 'slideshow', model: provider?.model || 'local-image', paid,
      generatedSeconds, pricing: paid ? 'provider-priced' : 'no video-provider charge',
      warning: paid ? 'This regeneration can consume provider credits. The provider invoice is authoritative.' : null
    };
  }

  async regenerate(productionId, sceneId, input = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before regenerating it', 409);
    const estimate = await this.regenerationEstimate(productionId, sceneId, input);
    if (estimate.paid && input.confirmPaid !== true) throw this.error('Confirm the paid scene regeneration before starting it', 409, 'PAID_CONFIRMATION_REQUIRED', estimate);

    const before = scene;
    let visual = {};
    let narration = {};
    try {
      await this.db.updateProductionScene(productionId, sceneId, { status: 'generating' });
      if (estimate.paid) {
        const provider = this.mediaGeneration.registry.get(estimate.provider);
        const settings = await this.mediaGeneration.settings();
        const request = provider.normalizeRequest({
          prompt: scene.prompt, duration: estimate.generatedSeconds, resolution: settings.resolution,
          aspectRatio: settings.aspectRatio, generateAudio: false, referenceImages: []
        });
        const outputPath = path.join(this.dataRoot, 'videos', 'scenes', `${productionId}_${scene.id}_r${scene.revision + 1}.mp4`);
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const result = await this.mediaGeneration.generateClip({
          jobId: `repair_${productionId}_${scene.id}_${scene.revision + 1}`,
          productionId, scene: { index: scene.position, prompt: scene.prompt }, provider, outputPath, request
        });
        visual = {
          assetType: 'video', assetOrigin: 'generated', assetPath: result.outputPath,
          provider: provider.id, model: result.task.model, externalTaskId: result.task.external_task_id,
          containsSyntheticMedia: true
        };
      } else {
        const profile = await this.db.getChannelProfile?.() || {};
        const assets = await this.videoGenerator.generateVisualAssets(scene.prompt, profile.visual_style || 'ethereal', 1);
        const assetPath = assets[0];
        if (!assetPath || !IMAGE_EXTENSIONS.has(path.extname(assetPath).toLowerCase()) || !await this.pathExists(assetPath)) {
          throw this.error('No real replacement image was generated; configure an image provider or upload an asset', 422, 'SCENE_ASSET_UNAVAILABLE');
        }
        visual = { assetType: 'image', assetOrigin: 'generated', assetPath, provider: 'image-provider', model: null, externalTaskId: null, containsSyntheticMedia: true };
      }

      if (scene.narrationStatus === 'stale' || input.regenerateNarration === true) {
        const audioPath = path.join(this.dataRoot, 'audio', 'scenes', productionId, `${String(scene.position).padStart(3, '0')}_r${scene.revision + 1}.mp3`);
        await fs.mkdir(path.dirname(audioPath), { recursive: true });
        const generatedPath = await this.videoGenerator.generateTTSAudio(scene.scriptText, audioPath);
        if (!await this.videoGenerator.isUsableAudioFile(generatedPath)) {
          throw this.error('Narration regeneration returned a simulation; configure a live TTS provider before rebuilding edited narration', 422, 'NARRATION_UNAVAILABLE');
        }
        const evidence = this.videoGenerator.lastNarrationResult || {};
        narration = {
          audioPath: generatedPath, duration: await this.narrationDuration(generatedPath, scene), narrationStatus: 'current',
          narrationProvider: evidence.provider || 'configured-tts', narrationModel: evidence.model || null,
          narrationTaskId: evidence.externalTaskId || null, narrationError: null,
          narrationGeneratedAt: evidence.generatedAt || new Date().toISOString(), narrationCost: evidence.cost || {}
        };
      }

      const next = await this.db.updateProductionScene(productionId, sceneId, {
        ...visual, ...narration, status: 'needs_rebuild', revision: scene.revision + 1,
        estimatedCost: estimate,
        actualCost: { generatedSeconds: estimate.generatedSeconds, provider: estimate.provider, amount: null, currency: null, invoiceRequired: estimate.paid }
      });
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate', before, after: next,
        costEvidence: next.actualCost
      });
      return { scene: next, estimate };
    } catch (error) {
      // Nothing was replaced, so the scene keeps what it had. The revision below records the failure.
      await this.db.updateProductionScene(productionId, sceneId, { status: before.status }).catch(() => {});
      await this.db.saveProductionSceneRevision({
        productionId, sceneId, action: 'regenerate', status: 'failed', before,
        after: {}, costEvidence: estimate, error: error.message
      }).catch(() => {});
      throw error;
    }
  }

  async replaceAsset(productionId, sceneId, file = {}) {
    const bundle = await this.getEditableBundle(productionId);
    const scene = bundle.scenes.find(item => item.id === sceneId);
    if (!scene) throw this.error('Scene not found', 404);
    if (scene.locked) throw this.error('Unlock this scene before replacing its asset', 409);
    if (file.rightsConfirmed !== true) throw this.error('Confirm that you have rights to the replacement asset', 400, 'RIGHTS_CONFIRMATION_REQUIRED');
    if (!Buffer.isBuffer(file.buffer) || !file.buffer.length) throw this.error('Replacement asset is empty', 400);

    const contentType = String(file.contentType || '').toLowerCase();
    const assetType = contentType.startsWith('image/') ? 'image' : contentType.startsWith('video/') ? 'video' : null;
    if (!assetType) throw this.error('Replacement assets must be an image or video', 415);
    const suppliedExtension = path.extname(String(file.filename || '')).toLowerCase();
    const extension = suppliedExtension || (assetType === 'video' ? '.mp4' : '.png');
    if ((assetType === 'video' && !VIDEO_EXTENSIONS.has(extension)) || (assetType === 'image' && !IMAGE_EXTENSIONS.has(extension))) {
      throw this.error('Replacement asset file type is not supported', 415);
    }
    const directory = path.join(this.dataRoot, 'scene-assets', productionId);
    const outputPath = path.join(directory, `${scene.id}_r${scene.revision + 1}${extension}`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(outputPath, file.buffer);
    try {
      if (assetType === 'video') {
        if (!await this.mediaGeneration?.isValidVideo?.(outputPath)) throw new Error('Video is not a valid, decodable MP4-compatible asset');
      } else {
        await sharp(outputPath).metadata();
      }
    } catch (error) {
      await fs.unlink(outputPath).catch(() => {});
      throw this.error(error.message || 'Replacement asset is invalid', 422);
    }

    const next = await this.db.updateProductionScene(productionId, sceneId, {
      assetType, assetOrigin: 'uploaded', assetPath: outputPath, provider: 'operator-upload', model: null,
      externalTaskId: null, rightsConfirmed: true, containsSyntheticMedia: file.containsSyntheticMedia === true,
      status: 'needs_rebuild', revision: scene.revision + 1,
      estimatedCost: {}, actualCost: { billed: false }
    });
    await this.db.saveProductionSceneRevision({
      productionId, sceneId, action: 'replace_asset', before: scene, after: next,
      costEvidence: { billed: false }
    });
    return next;
  }

  async narrationDuration(audioPath, scene) {
    try {
      return Math.max(2, (await this.getMediaDuration(audioPath)) + 0.5);
    } catch (error) {
      this.logger.warn(`Could not measure narration duration for scene ${scene.id}, keeping previous duration: ${error.message}`);
      return scene.duration;
    }
  }

  async rebuild(productionId) {
    const bundle = await this.getEditableBundle(productionId);
    const scenes = await this.db.listProductionScenes(productionId);
    if (!scenes.length) throw this.error('No scene manifest is available', 409);
    const missing = await this.rebuildBlockers(scenes);
    const fullNarrationReady = await this.videoGenerator.isUsableAudioFile(bundle.assets?.audio?.path);
    const currentSceneAudio = [];
    for (const scene of scenes) {
      if (scene.narrationStatus === 'current') currentSceneAudio.push(Boolean(scene.audioPath && await this.pathExists(scene.audioPath)));
    }
    if (currentSceneAudio.some(Boolean) && currentSceneAudio.some(value => !value)) {
      missing.push('The scene narration mix is incomplete; regenerate every missing narration segment');
    } else if (currentSceneAudio.length && currentSceneAudio.every(value => !value) && !fullNarrationReady) {
      missing.push('No usable production or scene narration audio is available');
    }
    if (missing.length) throw this.error(`Cannot rebuild: ${missing.join('; ')}`, 409, 'SCENE_REBUILD_BLOCKED', { blockers: missing });

    const timestamp = Date.now();
    const visualPath = path.join(this.dataRoot, 'videos', `${productionId}_repair_${timestamp}_visual.mp4`);
    const finalPath = path.join(this.dataRoot, 'videos', `${productionId}_repair_${timestamp}.mp4`);
    const captionsPath = path.join(this.dataRoot, 'captions', `${productionId}_repair_${timestamp}.srt`);
    await fs.mkdir(path.dirname(finalPath), { recursive: true });
    await fs.mkdir(path.dirname(captionsPath), { recursive: true });
    const allIntentionalSilence = scenes.every(scene => scene.narrationStatus === 'intentional_silence');
    const beats = bundle.assets?.video?.beats;
    // While the narration is as first recorded, it is used whole. Joining the cut pieces again can click.
    const untouched = Boolean(beats?.length === scenes.length && await this.pathExists(bundle.assets?.audio?.path)) &&
      scenes.every((scene, index) => scene.narrationStatus === 'current' &&
        path.basename(scene.audioPath || '') === `${String(index).padStart(3, '0')}_r1.mp3` &&
        Math.abs(Number(scene.duration) - Math.max(2, Number(beats[index].duration))) < 0.05);
    // A scene is listed as at least 2 seconds, so timing comes from the recording itself when it is reused.
    const timed = untouched ? scenes.map((scene, index) => ({ ...scene, duration: Number(beats[index].duration) })) : scenes;
    const audioPath = untouched
      ? bundle.assets.audio.path
      : await this.rebuildNarration(productionId, scenes, bundle.assets?.audio?.path, timestamp);
    if (beats?.length) {
      // Character stories are put together as they first were: stills zoom, and a short clip holds its last frame.
      await story().renderVideo(this.videoGenerator, timed.map(scene => ({
        duration: Number(scene.duration),
        imagePath: scene.assetType === 'image' ? scene.assetPath : null,
        videoPath: scene.assetType === 'video' ? scene.assetPath : null
      })), audioPath, finalPath, {
        motionEffect: await this.db.getSetting?.('video_motion_effect'), allowSilent: allIntentionalSilence,
        // Subtitles are drawn into the picture, as they are in a new video.
        ...await story().burnedCaptionOptions(this.db, timed.map(scene => ({ scriptText: scene.scriptText, duration: Number(scene.duration) })),
          path.join(this.dataRoot, 'captions', `${productionId}_burn_${timestamp}`), null)
      });
    } else {
      await this.videoGenerator.renderMediaTimeline(scenes.map(scene => ({
        type: scene.assetType, path: scene.assetPath, duration: scene.duration
      })), visualPath);
      await this.videoGenerator.addAudioToVideo(visualPath, audioPath, finalPath, { allowSilent: allIntentionalSilence });
      await fs.unlink(visualPath).catch(() => {});
    }
    await fs.writeFile(captionsPath, this.buildSRT(timed));
    const stats = await fs.stat(finalPath);
    const previousPath = bundle.assets?.finalVideo?.path || null;
    const containsSyntheticMedia = scenes.some(scene => scene.containsSyntheticMedia);
    const assets = {
      ...bundle.assets,
      audio: {
        ...(bundle.assets?.audio || {}), path: audioPath, simulated: false,
        status: allIntentionalSilence ? 'intentional_silence' : 'ready',
        intentionalSilence: allIntentionalSilence,
        provider: allIntentionalSilence ? 'operator-override' : 'scene-mix',
        model: allIntentionalSilence ? null : 'ffmpeg-concat',
        generatedAt: new Date().toISOString(), error: null,
        sceneMixed: scenes.some(scene => scene.audioPath) || scenes.some(scene => scene.narrationStatus === 'intentional_silence'),
        sceneEvidence: scenes.map(scene => ({
          sceneId: scene.id, status: scene.narrationStatus, provider: scene.narrationProvider,
          model: scene.narrationModel, externalTaskId: scene.narrationTaskId, generatedAt: scene.narrationGeneratedAt
        }))
      },
      captions: { path: captionsPath, format: 'srt', language: 'en', autoGenerated: true, sceneAware: true },
      finalVideo: {
        ...(bundle.assets?.finalVideo || {}), path: finalPath, previousPath, fileSize: stats.size,
        duration: timed.reduce((sum, scene) => sum + scene.duration, 0), simulated: false,
        provider: { actualProvider: 'scene-repair', model: 'mixed-assets', scenes: scenes.length }
      },
      sceneManifest: { count: scenes.length, version: 1, updatedAt: new Date().toISOString() }
    };
    const timeline = { ...bundle.timeline, sceneRepairAt: new Date().toISOString(), captionsGenerated: new Date().toISOString(), readyForUpload: new Date().toISOString() };
    await this.db.updateProductionData({
      id: productionId, status: 'ready', assets, timeline,
      scheduledPublishTime: bundle.scheduled_publish_time, priority: bundle.priority
    });
    for (const scene of scenes) await this.db.updateProductionScene(productionId, scene.id, { status: 'ready' });
    if (containsSyntheticMedia && bundle.provenance && !bundle.provenance.containsSyntheticMedia) {
      await this.db.saveContentProvenance(productionId, { ...bundle.provenance, containsSyntheticMedia: true, reviewedAt: null });
    }
    await this.db.saveProductionSceneRevision({
      productionId, sceneId: scenes[0].id, action: 'rebuild', before: { finalVideo: previousPath },
      after: { finalVideo: finalPath, captions: captionsPath },
      costEvidence: { billed: false, reusedScenes: scenes.length }
    });
    return { productionId, finalVideo: finalPath, previousVideo: previousPath, captions: captionsPath, scenes: scenes.length };
  }

  async rebuildNarration(productionId, scenes, fallbackAudioPath, timestamp) {
    const hasSceneAudio = scenes.some(scene => scene.audioPath && scene.narrationStatus === 'current');
    const allCurrentWithoutSegments = scenes.every(scene => scene.narrationStatus === 'current' && !scene.audioPath);
    if (!hasSceneAudio && allCurrentWithoutSegments) return fallbackAudioPath;
    const outputPath = path.join(this.dataRoot, 'audio', `${productionId}_scene_mix_${timestamp}.m4a`);
    const args = ['-y'];
    for (const scene of scenes) {
      if (scene.narrationStatus === 'intentional_silence') {
        args.push('-f', 'lavfi', '-t', Number(scene.duration).toFixed(2), '-i', 'anullsrc=r=48000:cl=mono');
      } else {
        args.push('-i', scene.audioPath);
      }
    }
    const filters = scenes.map((scene, index) => `[${index}:a]aresample=48000,apad,atrim=duration=${Number(scene.duration).toFixed(2)},asetpts=PTS-STARTPTS[a${index}]`);
    filters.push(`${scenes.map((_, index) => `[a${index}]`).join('')}concat=n=${scenes.length}:v=0:a=1[aout]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[aout]', '-c:a', 'aac', outputPath);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await runFFmpeg(args);
    return outputPath;
  }

  buildSRT(scenes) {
    const time = seconds => {
      const ms = Math.max(0, Math.round(seconds * 1000));
      const hours = Math.floor(ms / 3600000);
      const minutes = Math.floor((ms % 3600000) / 60000);
      const secs = Math.floor((ms % 60000) / 1000);
      const millis = ms % 1000;
      return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
    };
    let cursor = 0;
    let index = 1;
    const blocks = [];
    for (const scene of scenes) {
      const words = scene.scriptText.trim().split(/\s+/).filter(Boolean);
      const groups = [];
      for (let offset = 0; offset < words.length; offset += 8) groups.push(words.slice(offset, offset + 8).join(' '));
      const duration = Number(scene.duration);
      const perGroup = groups.length ? duration / groups.length : duration;
      for (const group of groups) {
        blocks.push(`${index++}\n${time(cursor)} --> ${time(cursor + perGroup)}\n${group}`);
        cursor += perGroup;
      }
      if (!groups.length) cursor += duration;
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  decorateScene(scene, productionId) {
    return {
      ...scene,
      assetUrl: scene.assetPath ? `/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(scene.id)}/asset?v=${scene.revision}` : null
    };
  }

  text(value, limit, label) {
    const output = String(value || '').trim();
    if (!output) throw this.error(`${label} is required`, 400);
    if (output.length > limit) throw this.error(`${label} must be ${limit.toLocaleString()} characters or less`, 400);
    return output;
  }

  array(value) {
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }

  async pathExists(filePath) {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() && stat.size > 0;
    } catch (_error) {
      return false;
    }
  }

  error(message, status = 400, code, details) {
    const error = new Error(message);
    error.status = status;
    if (code) error.code = code;
    if (details) error.details = details;
    return error;
  }
}

module.exports = { SceneRepairService, buildInitialSceneManifest, scriptScenes };
