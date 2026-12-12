import type { Application } from 'express';
import type { createOpenCodeClient } from '../server/lib/openchamber-sessions/opencode-client.js';
import type { createSessionMetadataStore } from '../server/lib/openchamber-sessions/session-metadata-store.js';
import type { MessageQueueOptions } from '../server/lib/message-queue/runtime.js';
import type { createSettingsRuntime } from '../server/lib/settings/settings-runtime.js';
import type { GlobalMessageStreamHub } from '../server/lib/event-stream/global-hub.js';

export interface HarnessOptions extends Pick<MessageQueueOptions, 'buildOpenCodeUrl' | 'getOpenCodeAuthHeaders'> {
  filterActive: ReturnType<typeof import('../server/lib/opencode/hidden-sessions.js').createHiddenSessionRegistry>['filterActive'];
  dataDir: string;
  publish: GlobalMessageStreamHub['injectEvent'];
  registerProject: ReturnType<typeof createSettingsRuntime>['registerSessionProject'];
  updateMetadata: ReturnType<typeof createSessionMetadataStore>['setSessionMetadata'];
  onProjectsChanged: () => void;
}

export function createDeepSeekIntegration(options: HarnessOptions & {
  createOpenCodeClient: typeof createOpenCodeClient;
  createProjectIdFromPath: (directory: string) => string;
  isEnterpriseMode: () => boolean;
}): {
  register(app: Application): void;
  getSessionDispatch: NonNullable<MessageQueueOptions['getSessionDispatch']>;
  stop(): Promise<void>;
};

export function decorateDeepSeekSession<Session>(session: Session): Session | (Session & {
  model: { providerID: string; id: string };
});
