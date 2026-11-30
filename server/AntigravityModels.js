const { createModelPicker } = require('./ModelPicker');

// Antigravity CLI model slugs used with agy --model.
// https://antigravity.google/docs/models (reviewed November 30, 2026)
const DEFAULT_MODEL = 'gemini-4-hydrogen-medium';
const MODELS = Object.freeze([
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (Extra High)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: DEFAULT_MODEL, label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (Extra High)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' }
].map(Object.freeze));

function createAntigravityModels(settings) {
  return createModelPicker(settings, {
    key: 'argon_model', label: 'Antigravity', options: MODELS, defaultModel: DEFAULT_MODEL,
    invalidMessage: 'Choose an Antigravity model from the list.'
  });
}

module.exports = { createAntigravityModels, DEFAULT_MODEL, MODELS };
