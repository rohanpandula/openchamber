export interface SessionRevertMarker {
  messageID?: string;
  partID?: string;
}

export interface SanitizedSessionListItem {
  id?: unknown;
  parentID?: unknown;
  projectID?: unknown;
  location?: unknown;
  subpath?: unknown;
  title?: unknown;
  agent?: unknown;
  model?: unknown;
  cost?: unknown;
  tokens?: unknown;
  outcome?: unknown;
  time?: unknown;
  metadata?: unknown;
  fork?: unknown;
  revert?: SessionRevertMarker;
}
