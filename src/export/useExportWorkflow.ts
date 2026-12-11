import { useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/locale';
import { loadExportAutoQaPreference, saveExportAutoQaPreference } from './autoQa';
import { createArtifactExporters } from './artifactExportOperations';
import {
  type BackgroundExportJobSetters,
  type BackgroundExportJob,
  type ExportJobStore,
} from './backgroundExportStore';
import { createExportVerifier } from './exportQaOperation';
import { createExportRunner } from './exportRunOperation';
import {
  checkMaitianDestination,
  ensureExportDestinationWritable,
  exportDestinationErrorMessage,
  exportDestinationTargetPath,
} from './exportDestination';
import type { ExportDestination } from './exportDestination';
import { immutableExportSnapshot } from './exportMediaPlan';
import { exportMediaExtension } from './exportMediaExtension';
import { materializeBlobMedia } from './materializeBlobMedia';
import {
  createServerExporter,
  rebindAndResumePersistedServerExport,
  retirePersistedServerExport,
} from './serverExportOperation';
import { createVideoExporter } from './videoExportOperation';
import { useExportDestination } from './useExportDestination';
import type {
  BrowserAbortRef,
  ExportEngineInfo,
  ExportOperationResult,
  ExportEngineReason,
  ExportProgress,
  ExportQaUiState,
  RenderEngine,
  Translate,
  UseExportWorkflowOptions,
  WorkflowOperations,
} from './exportWorkflowTypes';

export type {
  ExportPhase,
  ExportProgress,
  ExportQaUiState,
  ExportTab,
  RenderEngine,
} from './exportWorkflowTypes';

const COMMITTED_EXPORT = Object.freeze({ targetCommitted: true }) satisfies ExportOperationResult;

export function effectiveIncludeMg(
  includeMg: boolean,
  mgItems: ReadonlyArray<unknown>,
): boolean {
  return includeMg && mgItems.length > 0;
}

function createWorkflowOperations(
  options: UseExportWorkflowOptions,
  autoQaEnabled: boolean,
  browserAbortRef: BrowserAbortRef,
  destination: ExportDestination,
  setters: BackgroundExportJobSetters,
  targetPath: string,
  t: Translate,
): WorkflowOperations {
  const verifyCompletedExport = createExportVerifier({ fps: options.fps, state: options.state, t, ...setters });
  const exportServer = createServerExporter({
    autoQaEnabled,
    destination,
    options,
    targetPath,
    t,
    verifyCompletedExport,
    ...setters,
  });
  const artifacts = createArtifactExporters({ destination, options, t, ...setters });
  const exportVideo = createVideoExporter({
    autoQaEnabled,
    browserAbortRef,
    destination,
    exportServerVideo: (signal) => exportServer('video', signal),
    options,
    verifyCompletedExport,
    t,
    ...setters,
  });
  return {
    exportAudio: async (signal) => { await exportServer('audio', signal); return COMMITTED_EXPORT; },
    exportMg: async (signal) => { await artifacts.exportMg(signal); return COMMITTED_EXPORT; },
    exportSubtitles: async (signal) => { await artifacts.exportSubtitles(signal); return COMMITTED_EXPORT; },
    exportVideo: async (signal) => { await exportVideo(signal); return COMMITTED_EXPORT; },
    exportXml: async (signal) => { await artifacts.exportXml(signal); return COMMITTED_EXPORT; },
  };
}

export function suggestedExportFilename(options: UseExportWorkflowOptions): string | undefined {
  if (options.tab === 'video') return `${options.base}.${exportMediaExtension('video', options.codec)}`;
  if (options.tab === 'audio') return `${options.base}.mp3`;
  if (options.tab === 'subtitles') return `${options.base}.${options.subtitleFormat}`;
  if (options.tab === 'xml' && !effectiveIncludeMg(options.includeMg, options.mgItems)) {
    const suffix = options.nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere';
    return `${options.base}-${suffix}.fcpxml`;
  }
  return undefined;
}

function snapshotWorkflowOptions(options: UseExportWorkflowOptions): UseExportWorkflowOptions {
  return Object.freeze({
    ...options,
    includeMg: effectiveIncludeMg(options.includeMg, options.mgItems),
    state: immutableExportSnapshot(options.state),
    ...(options.project ? { project: immutableExportSnapshot(options.project) } : {}),
    subtitleCaptions: immutableExportSnapshot(options.subtitleCaptions),
    mgItems: immutableExportSnapshot(options.mgItems),
  });
}

const EMPTY_WORKFLOW = {
  busy: null,
  clock: 0,
  engineInfo: null,
  engineReason: null,
  error: null,
  failure: null,
  progress: null,
  qa: null,
  renderEngine: 'idle',
} satisfies {
  busy: string | null;
  clock: number;
  engineInfo: ExportEngineInfo | null;
  engineReason: ExportEngineReason;
  error: string | null;
  failure: null;
  progress: ExportProgress | null;
  qa: ExportQaUiState | null;
  renderEngine: RenderEngine;
};
const RECOVERED_SERVER_EXPORT_PREFIX = 'server-export-';

export function initialExportDialogJobId(jobs: readonly BackgroundExportJob[]): string | null {
  // Reopening a finished export should offer a new export, while a render still
  // in progress must retain its progress/cancel controls. Keep failure feedback.
  const active = jobs.findLast((job) => !['completed', 'failed', 'cancelled'].includes(job.progress.phase));
  if (active) return active.id;
  const latest = jobs.at(-1);
  return latest?.progress.phase === 'completed' ? null : latest?.id ?? null;
}

function recoveredServerRenderId(jobId: string | null): string | null {
  return jobId?.startsWith(RECOVERED_SERVER_EXPORT_PREFIX)
    ? jobId.slice(RECOVERED_SERVER_EXPORT_PREFIX.length)
    : null;
}

export function useExportWorkflow(options: UseExportWorkflowOptions, exportJobs: ExportJobStore) {
  const t = useT();
  const initialJobs = exportJobs.getSnapshot().jobs;
  const [viewedJobId, setViewedJobId] = useState<string | null>(() => initialExportDialogJobId(initialJobs));
  const [setupError, setSetupError] = useState<string | null>(null);
  const starting = useRef(false);
  const transfer = useRef<{ jobId: string; uploadId: string; origin: string } | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const [autoQaEnabled, setAutoQaEnabled] = useState(() => loadExportAutoQaPreference().enabled);
  const destinationState = useExportDestination(suggestedExportFilename(options));
  const jobSnapshot = useSyncExternalStore(exportJobs.subscribe, exportJobs.getSnapshot, exportJobs.getSnapshot);
  const viewedJob = viewedJobId ? jobSnapshot.jobs.find((job) => job.id === viewedJobId) : undefined;
  const state = viewedJob ?? EMPTY_WORKFLOW;

  const start = async (sendToMaitian: boolean) => {
    if (state.progress?.phase === 'completed' && !sendToMaitian) {
      options.onClose();
      return;
    }
    const retainedRenderId = recoveredServerRenderId(viewedJobId);
    if (retainedRenderId) {
      try {
        const retired = await retirePersistedServerExport(retainedRenderId);
        if (!retired) {
          setSetupError(t('此导出正在由另一个窗口恢复，请稍后重试'));
          return;
        }
      } catch (error) {
        setSetupError(exportDestinationErrorMessage(error, t));
        return;
      }
    }
    const sourceOptions = sendToMaitian ? { ...options, codec: 'h264' as const } : options;
    const filename = suggestedExportFilename(sourceOptions) ?? `${options.base}-${options.tab}`;
    const uploadId = sendToMaitian && transfer.current?.jobId === viewedJobId
      && (state.progress?.phase === 'failed' || state.progress?.phase === 'cancelled') ? transfer.current?.uploadId : undefined;
    const capturedDestination: ExportDestination = sendToMaitian
      ? { type: 'maitian', label: t('麦田'), uploadId: uploadId ?? crypto.randomUUID() }
      : destinationState.destination;
    let targetPath: string;
    try {
      targetPath = exportDestinationTargetPath(capturedDestination, filename);
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    setSetupError(null);
    let capturedOptions = snapshotWorkflowOptions(sourceOptions);
    const mediaPlanSnapshot = capturedOptions.project
      ? {
          ...capturedOptions.project,
          activeTimelineId: capturedOptions.timelineId ?? capturedOptions.project.activeTimelineId,
        }
      : capturedOptions.state;
    // The shared materialization preflight returns only a fully renderable
    // selected-timeline closure; any failed reachable blob rejects before a job.
    let maitianOrigin: string | undefined;
    try {
      if (sendToMaitian) maitianOrigin = await checkMaitianDestination();
      capturedOptions = await materializeBlobMedia(capturedOptions, { mediaPlanSnapshot });
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    const jobId = exportJobs.start({
      label: filename,
      targetPath,
      async execute({ signal, setters }) {
        const operations = createWorkflowOperations(
          capturedOptions,
          autoQaEnabled,
          browserAbortRef,
          capturedDestination,
          setters,
          targetPath,
          t,
        );
        const execute = createExportRunner({
          busy: null,
          operations,
          options: capturedOptions,
          prepareDestination: () => capturedDestination.type === 'maitian' ? Promise.resolve() : ensureExportDestinationWritable(capturedDestination),
          progress: null,
          signal,
          targetPath,
          t,
          ...setters,
        });
        await execute();
      },
    });
    if (capturedDestination.type === 'maitian' && maitianOrigin) transfer.current = { jobId, uploadId: capturedDestination.uploadId, origin: maitianOrigin };
    setViewedJobId(jobId);
  };
  const run = async (sendToMaitian = false) => {
    if (starting.current || state.busy || sendToMaitian && options.tab !== 'video') return;
    starting.current = true;
    try { await start(sendToMaitian); }
    finally { starting.current = false; }
  };
  const chooseDestination = async () => {
    setSetupError(null);
    try {
      const selected = await destinationState.chooseDestination();
      const renderId = recoveredServerRenderId(viewedJobId);
      if (!selected || !renderId || !viewedJob) return;
      const targetPath = exportDestinationTargetPath(selected, viewedJob.label);
      const jobId = await rebindAndResumePersistedServerExport({
        destination: selected,
        exportJobs,
        renderId,
        t,
        targetPath,
      });
      setViewedJobId(jobId);
    } catch (reason) {
      setSetupError(exportDestinationErrorMessage(reason, t));
    }
  };
  const toggleAutoQa = (enabled: boolean) => {
    setAutoQaEnabled(enabled);
    saveExportAutoQaPreference({ enabled });
  };

  return {
    autoQaEnabled,
    busy: state.busy,
    chooseDestination,
    choosingDestination: destinationState.choosingDestination,
    destination: destinationState.destination,
    engineInfo: state.engineInfo,
    engineReason: state.engineReason,
    cancelExport: () => {
      if (viewedJobId) exportJobs.cancel(viewedJobId);
      browserAbortRef.current?.abort();
    },
    cancelJob: (jobId: string) => { exportJobs.cancel(jobId); },
    clock: state.clock || Date.now(),
    error: state.error ?? setupError,
    failure: state.failure,
    jobs: jobSnapshot.jobs,
    maitianDraft: state.progress?.phase === 'completed' && transfer.current?.jobId === viewedJobId
      ? `${transfer.current.origin}/p#/ep/occ-${transfer.current.uploadId}` : null,
    progress: state.progress,
    qa: state.qa,
    renderEngine: state.renderEngine,
    resetFeedback: () => {
      setSetupError(null);
      setViewedJobId(null);
    },
    run,
    selectedJobId: viewedJobId,
    toggleAutoQa,
    viewJob: setViewedJobId,
  };
}
