import type { FramePresenceReport } from '../shared/types';

interface StoredFrameState extends FramePresenceReport {
  readonly frameId: number;
  readonly fullscreenEnteredAt: number;
}

export interface ArbiterDecision {
  readonly activeFrameId: number | null;
  readonly previousFrameId: number | null;
  readonly changed: boolean;
  readonly tabFrames: readonly number[];
}

export interface TabMediaFlags {
  readonly hasVideo: boolean;
  readonly hasSubtitles: boolean;
}

export interface FrameArbiter {
  updateFrame(
    tabId: number,
    frameId: number,
    report: FramePresenceReport,
    nowMs?: number,
  ): ArbiterDecision;
  removeFrame(tabId: number, frameId: number): ArbiterDecision;
  removeTab(tabId: number): void;
  getActiveFrameId(tabId: number): number | null;
  getTabMediaFlags(tabId: number): TabMediaFlags;
}

function selectActiveFrame(frames: Map<number, StoredFrameState>): number | null {
  const candidates = Array.from(frames.values());
  if (candidates.length === 0) {
    return null;
  }

  const mediaCandidates = candidates.filter((f) => f.hasVideo || f.hasSubtitles);
  const fullscreenMedia = mediaCandidates.filter((f) => f.isFullscreen);
  if (fullscreenMedia.length > 0) {
    fullscreenMedia.sort((a, b) => {
      // Child player iframe entering fullscreen owns HUD ahead of outer top frame wrapper
      if (a.frameId === 0 && b.frameId !== 0) {
        return 1;
      }
      if (b.frameId === 0 && a.frameId !== 0) {
        return -1;
      }
      if (b.fullscreenEnteredAt !== a.fullscreenEnteredAt) {
        return b.fullscreenEnteredAt - a.fullscreenEnteredAt;
      }
      return a.frameId - b.frameId;
    });
    return fullscreenMedia[0]?.frameId ?? null;
  }

  if (mediaCandidates.length === 0) {
    const fullscreenAny = candidates.filter((f) => f.isFullscreen);
    if (fullscreenAny.length > 0) {
      fullscreenAny.sort((a, b) => b.fullscreenEnteredAt - a.fullscreenEnteredAt || a.frameId - b.frameId);
      return fullscreenAny[0]?.frameId ?? null;
    }
    return null;
  }

  const topFrame = mediaCandidates.find((f) => f.frameId === 0);
  if (topFrame && (topFrame.isPlaying || topFrame.hasSubtitles)) {
    return 0;
  }

  const playing = mediaCandidates.filter((f) => f.isPlaying);
  if (playing.length > 0) {
    playing.sort((a, b) => a.frameId - b.frameId);
    return playing[0]?.frameId ?? null;
  }

  if (topFrame) {
    return 0;
  }

  mediaCandidates.sort((a, b) => a.frameId - b.frameId);
  return mediaCandidates[0]?.frameId ?? null;
}

export function createFrameArbiter(): FrameArbiter {
  const tabMaps = new Map<number, Map<number, StoredFrameState>>();
  const activeByTab = new Map<number, number | null>();

  function recompute(tabId: number): ArbiterDecision {
    const frames = tabMaps.get(tabId);
    const previousFrameId = activeByTab.get(tabId) ?? null;
    const nextFrameId = frames ? selectActiveFrame(frames) : null;
    if (!frames || frames.size === 0) {
      activeByTab.delete(tabId);
    } else {
      activeByTab.set(tabId, nextFrameId);
    }

    return {
      activeFrameId: nextFrameId,
      previousFrameId,
      changed: nextFrameId !== previousFrameId,
      tabFrames: frames ? Array.from(frames.keys()) : [],
    };
  }

  return {
    updateFrame(
      tabId: number,
      frameId: number,
      report: FramePresenceReport,
      nowMs = Date.now(),
    ): ArbiterDecision {
      let frames = tabMaps.get(tabId);
      if (!frames) {
        frames = new Map<number, StoredFrameState>();
        tabMaps.set(tabId, frames);
      }

      const prev = frames.get(frameId);
      const fullscreenEnteredAt = report.isFullscreen
        ? prev?.isFullscreen
          ? prev.fullscreenEnteredAt
          : nowMs
        : 0;

      frames.set(frameId, {
        ...report,
        frameId,
        fullscreenEnteredAt,
      });

      return recompute(tabId);
    },

    removeFrame(tabId: number, frameId: number): ArbiterDecision {
      const frames = tabMaps.get(tabId);
      if (frames) {
        frames.delete(frameId);
        if (frames.size === 0) {
          tabMaps.delete(tabId);
        }
      }
      return recompute(tabId);
    },

    removeTab(tabId: number): void {
      tabMaps.delete(tabId);
      activeByTab.delete(tabId);
    },

    getActiveFrameId(tabId: number): number | null {
      return activeByTab.get(tabId) ?? null;
    },

    getTabMediaFlags(tabId: number): TabMediaFlags {
      const frames = tabMaps.get(tabId);
      if (!frames || frames.size === 0) {
        return { hasVideo: false, hasSubtitles: false };
      }
      let hasVideo = false;
      let hasSubtitles = false;
      for (const frame of frames.values()) {
        if (frame.hasVideo) {
          hasVideo = true;
        }
        if (frame.hasSubtitles) {
          hasSubtitles = true;
        }
      }
      return { hasVideo, hasSubtitles };
    },
  };
}
