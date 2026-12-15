export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const THINKING_SUFFIX = new RegExp(':(' + THINKING_LEVELS.join('|') + ')$');
export const API_PREFIX = 'pi-remote-model-';
export const TOOL_ID_PREFIX = 'pi-remote-model-';
export const apiFor = (provider) => API_PREFIX + provider;
export const MISSING_PROVIDER =
  'The saved provider is unavailable. Choose a model in /model or pass --model before continuing.';
export const MODE_ENTRY = 'remote-model-mode';
export const CHECKPOINT_ENTRY = 'remote-model-session';
export const SELECTION_ENTRY = 'remote-model-selection';
export const RELOAD_ENTRY = 'remote-model-reload';
