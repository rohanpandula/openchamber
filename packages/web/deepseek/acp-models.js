import { asNonEmptyString, isRecord } from './values.js';
import { z } from 'zod';

export const BACKEND_ID = 'deepseek';

const modelOptionValue = (providerId, modelId) => JSON.stringify([providerId, modelId]);

export const buildSnapshotModels = (envObj = {}) => {
  const providerId = envObj.DEEPSEEK_PROVIDER || 'deepseek-official';
  const defaultId = envObj.DEEPSEEK_MODEL || 'deepseek-v4-flash';
  const ids = (envObj.DEEPSEEK_MODELS || defaultId).split(',').map((id) => id.trim()).filter(Boolean);
  return Object.freeze(ids.map((modelId) => Object.freeze({
    id: modelOptionValue(providerId, modelId),
    label: modelId,
    description: providerId,
    default: modelId === defaultId,
    raw: { providerId, modelID: modelId },
  })));
};

export const CAPABILITIES = Object.freeze({
  chat: true,
  sessions: true,
  models: true,
  shell: false,
  share: false,
  delete: true,
  agents: false,
  providers: false,
  auth: false,
  commands: false,
  config: true,
  skills: false,
  approvals: true,
});

export const normalizeModel = (model) => {
  if (!model) return null;
  if (z.string().safeParse(model).success) return { providerID: BACKEND_ID, modelID: model };
  if (isRecord(model) && asNonEmptyString(model.modelID)) {
    return { providerID: model.providerID ?? BACKEND_ID, modelID: model.modelID };
  }
  return null;
};

export const flattenModelOptions = (options) => {
  const flat = [];
  for (const opt of options) {
    if (Array.isArray(opt.options)) {
      for (const child of opt.options) {
        flat.push({ id: child.value, label: child.name, description: opt.name });
      }
    } else if (opt.value) {
      flat.push({ id: opt.value, label: opt.name });
    }
  }
  return flat;
};

const resolveModelValue = (appServer, defaultProvider, entry, acpSessionId, model) => {
  if (!model) return null;
  if (z.string().safeParse(model).success && model.startsWith('[')) return model;
  let providerID;
  let modelID;
  if (z.string().safeParse(model).success) {
    const segs = model.split('/').filter(Boolean);
    modelID = segs[segs.length - 1] || model;
    providerID = segs.length > 1 ? segs[segs.length - 2] : defaultProvider;
  } else {
    providerID = model.providerID || model.provider || defaultProvider;
    modelID = model.modelID || model.id;
  }
  if (!modelID) return null;
  if (entry?.acpSessionId && entry.session.directory) {
    const state = appServer.getSessionConfig?.({ directory: entry.session.directory, sessionId: acpSessionId });
    const opts = state?.configOptions?.find((c) => c.id === 'model')?.options ?? [];
    const flat = flattenModelOptions(opts);
    const match = flat.find((o) => o.id === modelOptionValue(providerID, modelID))
      || flat.find((o) => o.label === modelID)
      || flat.find((o) => o.id === modelID);
    if (match) return match.id;

    if (flat.length > 0) {
      console.warn(`[deepseek-backend] model ${providerID}/${modelID} not offered; using ${flat[0].label}`);
      return flat[0].id;
    }
  }
  return modelOptionValue(providerID, modelID);
};

export const applyModel = async (appServer, defaultProvider, entry, acpSessionId, model) => {
  const value = resolveModelValue(appServer, defaultProvider, entry, acpSessionId, model);
  if (!value || !entry.session.directory) return;
  try {
    await appServer.setConfigOption({
      directory: entry.session.directory,
      sessionId: acpSessionId,
      configId: 'model',
      value,
    });
  } catch (err) {
    console.warn(`[deepseek-backend] set model failed: ${err?.message}`);
  }
};
