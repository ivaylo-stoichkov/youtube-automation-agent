// A script as the parts a person edits before anything is paid for beyond writing.
const WORDS_PER_MINUTE = 150;

const clean = (value, max) => String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);

function draftOf(script) {
  return {
    title: script.title,
    hook: script.hook?.text || '',
    // Template scripts keep some sections as steps or lists, which are left as written.
    sections: (script.mainContent?.sections || []).map(section => ({
      title: section.title || '',
      text: Array.isArray(section.content) ? section.content.join('\n') : typeof section.content === 'string' ? section.content : null
    })),
    facts: script.factsToCheck || [],
    closing: [script.callToAction?.subscribe, script.callToAction?.like, script.callToAction?.comment].filter(Boolean).join('\n')
  };
}

// Returns a new script with the edits applied. Parts that were not sent stay as they were.
function applyDraft(script, edits = {}) {
  const next = JSON.parse(JSON.stringify(script));
  if (edits.title !== undefined) {
    next.title = clean(edits.title, 100);
    if (!next.title) throw new Error('The title cannot be empty');
  }
  if (edits.hook !== undefined && next.hook) {
    next.hook.text = clean(edits.hook, 1000);
    if (!next.hook.text) throw new Error('The opening line cannot be empty');
  }
  if (Array.isArray(edits.sections)) {
    const sections = next.mainContent?.sections || [];
    if (edits.sections.length !== sections.length) throw new Error('The script has changed. Open it again.');
    edits.sections.forEach((edit, index) => {
      const section = sections[index];
      if (edit.title !== undefined) section.title = clean(edit.title, 200) || section.title;
      if (typeof edit.text !== 'string') return;
      const lines = clean(edit.text, 20000).split('\n').map(line => line.trim()).filter(Boolean);
      if (!lines.length) throw new Error(`Section ${index + 1} cannot be empty`);
      section.content = Array.isArray(section.content) ? lines : lines.join(' ');
    });
  }
  if (edits.closing !== undefined && next.callToAction) {
    Object.assign(next.callToAction, { subscribe: clean(edits.closing, 1000), like: '', comment: '' });
  }
  return next;
}

function spokenMinutes(text) {
  const words = String(text).split(/\s+/).filter(Boolean).length;
  return { words, minutes: Math.round(words / WORDS_PER_MINUTE * 10) / 10 };
}

module.exports = { draftOf, applyDraft, spokenMinutes };
