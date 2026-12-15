import { stripVTControlCharacters } from 'node:util';
import { apiFor } from './constants.js';

const PLAN_MARKS = new Map([
  ['pending', '[ ]'],
  ['in_progress', '[>]'],
  ['completed', '[x]'],
]);

export function displayLine(value) {
  return typeof value === 'string'
    ? stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
    : '';
}

// Format a JSON-like preview without serializing megabytes of tool input.
export function boundedJsonPreview(value, limit = 160) {
  let out = '';
  const seen = new Set();
  const append = (text) => {
    if (out.length >= limit) return false;
    out += text.slice(0, limit - out.length);
    return out.length < limit;
  };
  const write = (v) => {
    if (out.length >= limit) return false;
    if (v === null) return append('null');
    const type = typeof v;
    if (type === 'string') return append(JSON.stringify(v.slice(0, limit + 16)));
    if (type === 'number' || type === 'boolean' || type === 'bigint') return append(String(v));
    if (type !== 'object') return true;
    if (seen.has(v)) return append('"[Circular]"');
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (!append('[')) return false;
        for (let i = 0; i < v.length; i++) {
          if (i > 0 && !append(',')) return false;
          const item = v[i];
          const itemType = typeof item;
          if (!write(item === undefined || itemType === 'function' || itemType === 'symbol' ? null : item))
            return false;
        }
        return append(']');
      }
      if (!append('{')) return false;
      let first = true;
      for (const [k, entry] of Object.entries(v)) {
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
        if (!first && !append(',')) return false;
        first = false;
        if (!append(JSON.stringify(k.slice(0, limit + 16)) + ':')) return false;
        if (!write(entry)) return false;
      }
      return append('}');
    } finally {
      seen.delete(v);
    }
  };
  write(value);
  return displayLine(out).slice(0, limit);
}

export function createProgressTracker(pi) {
  let planVisible = false;
  let preview;

  function clearProgress(ctx) {
    if (planVisible) ctx.ui.setWidget('remote-model-plan', undefined);
    if (preview) ctx.ui.setStatus('remote-model-tool', undefined);
    planVisible = false;
    preview = undefined;
  }

  pi.on('provider_stream_event', ({ api, provider, data }, ctx) => {
    if (!ctx.hasUI || api !== apiFor(provider)) return;
    if (data?.type === 'plan' && Array.isArray(data.entries)) {
      const lines = [];
      for (const entry of data.entries) {
        const content = displayLine(entry?.content);
        if (content) lines.push((PLAN_MARKS.get(entry.status) ?? '[-]') + ' ' + content);
      }
      ctx.ui.setWidget('remote-model-plan', lines.length ? lines : undefined);
      planVisible = lines.length > 0;
    } else if (
      data?.type === 'tool_update' &&
      typeof data.toolCallId === 'string' &&
      data.status !== 'completed' &&
      data.status !== 'failed'
    ) {
      const prior = preview?.id === data.toolCallId ? preview : undefined;
      const summary = displayLine(data.rawInput?.toolSummary);
      const label = summary || displayLine(data.title) || displayLine(data.name) || prior?.label;
      if (label) {
        let args = prior?.args;
        if (data.rawInput != null) args = summary ? '' : boundedJsonPreview(data.rawInput, 160);
        if (!prior || prior.label !== label || prior.args !== args)
          ctx.ui.setStatus('remote-model-tool', args ? label + ' ' + args : label);
        preview = { id: data.toolCallId, label, args };
      }
    } else if (
      preview &&
      (data?.type === 'tool' || (data?.type === 'tool_update' && data.toolCallId === preview.id))
    ) {
      ctx.ui.setStatus('remote-model-tool', undefined);
      preview = undefined;
    }
  });

  return { clearProgress };
}
