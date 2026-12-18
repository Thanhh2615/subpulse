import { describe, expect, it } from 'vitest';
import { createFrameArbiter } from '../src/core/frame-arbiter';

describe('createFrameArbiter', () => {
  it('transfers HUD ownership cleanly to a cross-origin iframe entering fullscreen and restores top frame on exit', () => {
    const arbiter = createFrameArbiter();

    // Top frame has video + subtitles
    const d1 = arbiter.updateFrame(10, 0, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: true,
    }, 1000);
    expect(d1.activeFrameId).toBe(0);

    // Cross-origin iframe 7 loads secondary video (windowed) -> top frame stays owner
    const d2 = arbiter.updateFrame(10, 7, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    }, 1100);
    expect(d2.activeFrameId).toBe(0);
    expect(d2.changed).toBe(false);

    // User fullscreens iframe 7 player
    const d3 = arbiter.updateFrame(10, 7, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: true,
      hasSubtitles: false,
    }, 2000);
    expect(d3.activeFrameId).toBe(7);
    expect(d3.previousFrameId).toBe(0);
    expect(d3.changed).toBe(true);

    // User exits fullscreen -> ownership returns cleanly to top frame 0
    const d4 = arbiter.updateFrame(10, 7, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    }, 3000);
    expect(d4.activeFrameId).toBe(0);
    expect(d4.previousFrameId).toBe(7);
    expect(d4.changed).toBe(true);
  });

  it('picks an iframe player when top frame has no video', () => {
    const arbiter = createFrameArbiter();

    arbiter.updateFrame(20, 0, {
      hasVideo: false,
      isPlaying: false,
      isFullscreen: false,
      hasSubtitles: false,
    });

    const d = arbiter.updateFrame(20, 42, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: false,
    });
    expect(d.activeFrameId).toBe(42);
    expect(d.changed).toBe(true);

    const removed = arbiter.removeFrame(20, 42);
    expect(removed.activeFrameId).toBeNull();
  });

  it('keeps child iframe fullscreen priority even when top frame 0 reports fullscreen later', () => {
    const arbiter = createFrameArbiter();

    arbiter.updateFrame(30, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: true,
      hasSubtitles: false,
    }, 2000);

    // Delayed fullscreen IPC arriving later from outer frame 0 MUST NOT steal ownership
    const afterTop = arbiter.updateFrame(30, 0, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: true,
      hasSubtitles: false,
    }, 2500);

    expect(afterTop.activeFrameId).toBe(9);
  });

  it('does not let a non-media fullscreen wrapper frame steal HUD from an embedded video iframe and tracks live tab media flags', () => {
    const arbiter = createFrameArbiter();

    // Child iframe 9 owns active playing video
    arbiter.updateFrame(40, 9, {
      hasVideo: true,
      isPlaying: true,
      isFullscreen: false,
      hasSubtitles: true,
    }, 1000);

    // Top frame 0 fullscreens an outer wrapper div (no direct video/subtitles in frame 0)
    const decision = arbiter.updateFrame(40, 0, {
      hasVideo: false,
      isPlaying: false,
      isFullscreen: true,
      hasSubtitles: false,
    }, 1100);

    expect(decision.activeFrameId).toBe(9);
    expect(arbiter.getTabMediaFlags(40)).toEqual({
      hasVideo: true,
      hasSubtitles: true,
    });

    // Removing the video iframe drops live tab media flags cleanly to false
    arbiter.removeFrame(40, 9);
    expect(arbiter.getTabMediaFlags(40)).toEqual({
      hasVideo: false,
      hasSubtitles: false,
    });
  });
});
