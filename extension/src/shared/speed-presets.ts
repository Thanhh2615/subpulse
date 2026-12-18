export type SpeedPresetId = 'livestream' | 'cinema' | 'lecture' | 'economy';

export interface SpeedPresetValues {
  readonly vadPauseMs: number;
  readonly vadMaxSegmentMs: number;
  readonly lookaheadSeconds: number;
  readonly backpressureMax: number;
}

export interface SpeedPreset {
  readonly id: SpeedPresetId;
  readonly name: string;
  readonly badge: string;
  readonly summary: string;
  readonly recommendedFor: string;
  readonly values: SpeedPresetValues;
}

export const SPEED_PRESETS: readonly SpeedPreset[] = [
  {
    id: 'livestream',
    name: 'Livestream & Gaming',
    badge: 'Siêu nhanh',
    summary: 'Phản hồi nhanh nhất cho hội thoại ngắn, trận đấu trực tiếp và stream nói nhanh.',
    recommendedFor: 'Gợi ý: Deepgram Nova Live / Gemini Live',
    values: {
      vadPauseMs: 220,
      vadMaxSegmentMs: 1800,
      lookaheadSeconds: 15,
      backpressureMax: 1,
    },
  },
  {
    id: 'cinema',
    name: 'Phim & Anime (Mặc định)',
    badge: 'Cân bằng',
    summary: 'Giữ nhịp ngắt câu tự nhiên, đón đầu 30 giây phụ đề mềm cho trải nghiệm 0ms.',
    recommendedFor: 'Gợi ý: Gemini Live / Gemini Flash',
    values: {
      vadPauseMs: 320,
      vadMaxSegmentMs: 2400,
      lookaheadSeconds: 30,
      backpressureMax: 2,
    },
  },
  {
    id: 'lecture',
    name: 'Học tập & Hội thảo',
    badge: 'Trọn câu',
    summary: 'Chờ dứt câu dài để giữ mạch lập luận, hạn chế cắt ngang thuật ngữ chuyên ngành.',
    recommendedFor: 'Gợi ý: Groq Whisper / Gemini Audio VAD',
    values: {
      vadPauseMs: 560,
      vadMaxSegmentMs: 3800,
      lookaheadSeconds: 45,
      backpressureMax: 3,
    },
  },
  {
    id: 'economy',
    name: 'Tiết kiệm API & Mạng yếu',
    badge: 'Ít request',
    summary: 'Gom đoạn thoại dài hơn để giảm số lượt gọi API/phút và ổn định khi mạng chập chờn.',
    recommendedFor: 'Gợi ý: Groq Whisper / Local Companion',
    values: {
      vadPauseMs: 700,
      vadMaxSegmentMs: 4200,
      lookaheadSeconds: 20,
      backpressureMax: 2,
    },
  },
];

export function getSpeedPresetById(id: string): SpeedPreset | undefined {
  return SPEED_PRESETS.find((preset) => preset.id === id);
}

export function detectMatchingSpeedPreset(
  values: SpeedPresetValues,
): SpeedPresetId | 'custom' {
  const matched = SPEED_PRESETS.find(
    (preset) =>
      preset.values.vadPauseMs === values.vadPauseMs &&
      preset.values.vadMaxSegmentMs === values.vadMaxSegmentMs &&
      preset.values.lookaheadSeconds === values.lookaheadSeconds &&
      preset.values.backpressureMax === values.backpressureMax,
  );
  return matched ? matched.id : 'custom';
}
