export const asNonEmptyString = (value) => typeof value === 'string' ? value.trim() || null : null;
export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
