import { useRef } from 'react';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSelectionStore } from '@/sync/selection-store';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSync } from '@/sync/use-sync';
import { continueWithOpenCode } from '@/lib/opencode/continueWithOpenCode';
import { toast } from 'sonner';
import { opencodeClient } from '@/lib/opencode/client';
import { captureRuntimeInstance } from '@/lib/runtime-switch';

export function useBackendContinuation(sourceId: string | null | undefined, directory: string | null | undefined, controlled: boolean) {
    const sync = useSync();
    const handoffPending = useRef(false);
    return async (providerId: string, modelId: string, variant?: string | null) => {
        if (!sourceId || providerId === 'deepseek-harness') return false;
        if (handoffPending.current) return true;
        const isCurrentRuntime = captureRuntimeInstance();
        const stillSelected = () => isCurrentRuntime() && (controlled || useSessionUIStore.getState().currentSessionId === sourceId);
        handoffPending.current = true;
        try {
            const source = await opencodeClient.getSession(sourceId, directory);
            if (!stillSelected()) return true;
            if (source.metadata?.openchamberBackend !== 'deepseek') return false;
            if (controlled) { toast.error('Open this chat in the main view to switch its backend.'); return true; }
            const continued = await continueWithOpenCode(sourceId, { providerID: providerId, id: modelId, variant }, directory);
            if (!stillSelected()) return true;
            await sync.syncSession(continued.id, true, continued.directory);
            if (!stillSelected()) return true;
            useSelectionStore.getState().saveSessionModelSelection(continued.id, providerId, modelId);
            useSessionUIStore.getState().setCurrentSession(continued.id, continued.directory);
            const { setProvider, setModel, setCurrentVariant } = useConfigStore.getState();
            setProvider(providerId);
            setModel(modelId);
            setCurrentVariant(variant ?? undefined);
            useUIStore.getState().addRecentModel(providerId, modelId);
            return true;
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not switch conversation backend.');
            return true;
        } finally { handoffPending.current = false; }
    };
}
