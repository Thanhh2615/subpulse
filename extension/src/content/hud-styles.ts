export const HUD_SHADOW_STYLES = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  pointer-events: none;
  font-family: "Geist", system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  color: #ebeef5;
}

.sp-root {
  --sp-font: 22px;
  --sp-opacity: 0.78;
  --sp-pos-x: 50%;
  --sp-pos-y: 84%;
  position: fixed;
  inset: 12px;
  pointer-events: none;
  user-select: none;
}

.sp-root.sp-hidden {
  display: none;
}

.sp-stage {
  --sp-drag-dx: 0px;
  --sp-drag-dy: 0px;
  position: absolute;
  left: var(--sp-pos-x);
  top: var(--sp-pos-y);
  transform: translate3d(
    calc(-1 * var(--sp-pos-x) + var(--sp-drag-dx)),
    calc(-1 * var(--sp-pos-y) + var(--sp-drag-dy)),
    0
  );
  width: max-content;
  max-width: min(84ch, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}

.sp-stage[data-dragging="true"] {
  will-change: transform;
}

.sp-sub-band {
  max-width: 100%;
  text-align: center;
  border-radius: 6px;
  transition: opacity 150ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}

.sp-sub-band:empty,
.sp-sub-band[data-empty="true"] {
  display: none;
}

.sp-sub-band[data-backdrop="glass"] {
  background: rgba(12, 13, 18, var(--sp-opacity));
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  padding: 8px 16px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.50);
}

.sp-sub-band[data-backdrop="cinema"] {
  background: transparent;
  border: none;
  padding: 4px 8px;
  text-shadow:
    0 2px 6px rgba(0, 0, 0, 0.96),
    0 0 2px rgba(0, 0, 0, 1),
    1px 1px 0 rgba(0, 0, 0, 0.95);
}

.sp-sub-band[data-backdrop="solid"] {
  background: rgba(6, 7, 10, var(--sp-opacity));
  border: 1.5px solid rgba(255, 255, 255, 0.24);
  padding: 8px 16px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.58);
}

.sp-orig {
  font-size: max(12px, calc(var(--sp-font) * 0.66));
  line-height: 1.3;
  color: rgba(163, 168, 184, 0.84);
  margin-bottom: 4px;
  font-weight: 400;
  overflow-wrap: anywhere;
}

.sp-trans {
  font-size: var(--sp-font);
  line-height: 1.32;
  font-weight: 500;
  color: #ebeef5;
  overflow-wrap: anywhere;
}

.sp-stable {
  color: #ebeef5;
}

.sp-unstable {
  color: rgba(163, 168, 184, 0.80);
}

.sp-capsule {
  pointer-events: auto;
  touch-action: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: rgba(12, 13, 18, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.14);
  backdrop-filter: blur(10px);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.48);
  font-size: 11px;
  color: #a3a8b8;
  transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sp-capsule[data-faded="true"] {
  opacity: 0;
  pointer-events: none;
}

.sp-capsule[data-dragging="true"] {
  cursor: grabbing;
}

.sp-drag-grip {
  cursor: grab;
  padding: 2px 6px;
  color: #838a9e;
  font-weight: 600;
  letter-spacing: 1px;
  touch-action: none;
}

.sp-drag-grip:active:not([data-locked="true"]) {
  cursor: grabbing;
}

.sp-drag-grip[data-locked="true"] {
  cursor: default;
  opacity: 0.45;
}

.sp-telemetry {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: #6ee7b7;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(52, 211, 153, 0.13);
  border: 1px solid rgba(52, 211, 153, 0.28);
  white-space: nowrap;
}

.sp-telemetry[data-mode="SUB"] {
  color: #2dd4bf;
  background: rgba(20, 184, 166, 0.12);
  border-color: rgba(20, 184, 166, 0.32);
}

.sp-telemetry[data-mode="IDLE"] {
  color: #a3a8b8;
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(255, 255, 255, 0.14);
}

.sp-telemetry[data-mode="AUTH_REQUIRED"],
.sp-telemetry[data-mode="RECONNECTING"] {
  color: #fcd34d;
  background: rgba(251, 191, 36, 0.13);
  border-color: rgba(251, 191, 36, 0.32);
}

.sp-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: #a3a8b8;
  font-size: 11px;
  font-weight: 500;
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms cubic-bezier(0.22, 1, 0.36, 1), border-color 140ms cubic-bezier(0.22, 1, 0.36, 1), color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sp-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #ebeef5;
}

.sp-btn[data-active="true"] {
  color: #2dd4bf;
  background: rgba(20, 184, 166, 0.14);
  border-color: rgba(20, 184, 166, 0.34);
}

.sp-toast {
  pointer-events: auto;
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: min(76ch, 90vw);
  display: none;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 6px;
  background: #0c0d12;
  border: 1px solid rgba(251, 191, 36, 0.34);
  font-size: 12px;
  color: #fcd34d;
}

.sp-toast[data-visible="true"] {
  display: inline-flex;
}

.sp-stage[data-toast-side="bottom"] .sp-toast {
  bottom: auto;
  top: calc(100% + 8px);
}

.sp-stage[data-toast-align="left"] .sp-toast {
  left: 0;
  transform: none;
}

.sp-stage[data-toast-align="right"] .sp-toast {
  left: auto;
  right: 0;
  transform: none;
}

.sp-rail {
  pointer-events: auto;
  position: fixed;
  top: 16px;
  right: 16px;
  bottom: 72px;
  width: min(320px, 82vw);
  background: rgba(12, 13, 18, 0.94);
  backdrop-filter: blur(14px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  display: none;
  flex-direction: column;
  overflow: hidden;
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.60);
}

.sp-rail[data-open="true"] {
  display: flex;
}

.sp-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.10);
  font-size: 12px;
  font-weight: 500;
  color: #ebeef5;
}

.sp-rail-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sp-rail-item {
  text-align: left;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 6px;
  padding: 8px 10px;
  cursor: pointer;
}

.sp-rail-item:hover {
  background: rgba(255, 255, 255, 0.07);
  border-color: rgba(255, 255, 255, 0.18);
}

.sp-rail-meta {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: #838a9e;
  margin-bottom: 2px;
}

.sp-rail-trans {
  font-size: 12px;
  color: #ebeef5;
  font-weight: 500;
  line-height: 1.35;
}

.sp-rail-orig {
  font-size: 11px;
  color: #838a9e;
  margin-top: 2px;
}
`;
