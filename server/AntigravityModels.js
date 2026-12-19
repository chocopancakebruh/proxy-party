const { createModelPicker } = require('./ModelPicker');

// Antigravity CLI model slugs used with agy --model.
// https://antigravity.google/docs/models (reviewed December 18, 2026)
const DEFAULT_MODEL = 'gemini-4-hydrogen-medium';
const MODELS = Object.freeze([
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (Extra High)' },
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (Extra High)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: DEFAULT_MODEL, label: 'Gemini Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (Extra High)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' }
].map(Object.freeze));

// agy can report a slug or a display name. Older labels include the "4"
// still present in Neon, Hydrogen and Carbon slugs. Keep the effort in both.
function matchesAntigravityModel(model, reported) {
  if (typeof reported !== 'string') return false;
  const option = MODELS.find(item => item.id === model);
  const normalize = name => {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    return option?.id.endsWith('-xhigh') ? key.replace(/extra(?:high)?$/, 'xhigh') : key;
  };
  const actual = normalize(reported);
  if (actual === normalize(model)) return true;
  // A display-name change must not make a different CLI slug a match.
  return Boolean(option && reported.trim().includes(' ') && actual === normalize(option.label));
}

function createAntigravityModels(settings) {
  return createModelPicker(settings, {
    key: 'argon_model', label: 'Antigravity', options: MODELS, defaultModel: DEFAULT_MODEL,
    invalidMessage: 'Choose an Antigravity model from the list.'
  });
}

module.exports = { createAntigravityModels, DEFAULT_MODEL, MODELS, matchesAntigravityModel };
