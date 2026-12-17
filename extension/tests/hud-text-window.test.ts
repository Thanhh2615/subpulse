import { describe, expect, it } from 'vitest';
import {
  computeHudMaxChars,
  formatHudDisplayWindow,
  formatHudOriginalWindow,
} from '../src/core/hud-text-window';

describe('hud-text-window', () => {
  it('computes adaptive character limits scaled by fontSizePx and clamped safely', () => {
    expect(computeHudMaxChars(22, 'translated')).toBe(130);
    expect(computeHudMaxChars(36, 'translated')).toBe(79);
    expect(computeHudMaxChars(14, 'translated')).toBe(160);
    expect(computeHudMaxChars(22, 'original')).toBe(115);
    expect(computeHudMaxChars(36, 'original')).toBe(70);
    expect(computeHudMaxChars(14, 'original')).toBe(140);
  });

  it('keeps short strings unchanged and slices long sentences at word boundaries keeping the newest tail', () => {
    const shortLine = 'Chúng ta đang chịu đựng lạm phát kéo dài.';
    expect(formatHudOriginalWindow(shortLine, 130)).toBe(shortLine);

    const longOath =
      'và giơ tay phải lên và đọc theo tôi. Tôi, Ronald Reagan, xin trịnh trọng tuyên thệ rằng tôi sẽ thực hiện trung thành chức vụ Tổng thống Hợp chủng quốc Hoa Kỳ, và tận tâm bảo vệ, che chở và giữ gìn Hiến pháp Hợp chủng quốc Hoa Kỳ. Xin Chúa phù hộ.';
    const windowed = formatHudOriginalWindow(longOath, 130);
    expect(windowed.startsWith('…')).toBe(true);
    expect(Array.from(windowed).length).toBeLessThanOrEqual(130);
    expect(windowed.endsWith('Xin Chúa phù hộ.')).toBe(true);
    // Word boundary snap: first character after ellipsis must not be a cut fragment of "trọng"
    expect(windowed).not.toMatch(/^…[a-zà-ỹ]{1,2}\s/i);
  });

  it('preserves stable vs unstable styling boundary and falls back cleanly when unstable exceeds budget', () => {
    const longStable =
      'Tôi, Ronald Reagan, xin trịnh trọng tuyên thệ rằng tôi sẽ thực hiện trung thành chức vụ Tổng thống Hợp chủng quốc Hoa Kỳ, và tận tâm bảo vệ';
    const shortUnstable = 'Hiến pháp Hoa Kỳ.';

    const splitA = formatHudDisplayWindow(longStable, shortUnstable, 90);
    expect(splitA.unstableText).toBe(shortUnstable);
    expect(splitA.stableText.startsWith('…')).toBe(true);
    expect(
      Array.from(splitA.stableText).length + 1 + Array.from(splitA.unstableText).length,
    ).toBeLessThanOrEqual(90);

    const longUnstable =
      'đây là phần chữ tạm rất dài vượt quá giới hạn ký tự tối đa của cửa sổ hiển thị trên màn hình xem phim hiện tại của người dùng';
    const splitB = formatHudDisplayWindow('Phần đầu cũ', longUnstable, 64);
    expect(splitB.stableText).toBe('');
    expect(splitB.unstableText.startsWith('…')).toBe(true);
    expect(Array.from(splitB.unstableText).length).toBeLessThanOrEqual(64);
  });

  it('never overshoots maxChars when unstable text approaches limit - 4..limit - 1', () => {
    const limit = 20;
    const stable = 'Đây là phần văn bản ổn định dài';
    for (const uLen of [15, 16, 17, 18, 19]) {
      const unstable = 'a'.repeat(uLen);
      const res = formatHudDisplayWindow(stable, unstable, limit);
      const total =
        Array.from(res.stableText).length +
        (res.stableText ? 1 : 0) +
        Array.from(res.unstableText).length;
      expect(total, `unstableLen=${uLen}`).toBeLessThanOrEqual(limit);
    }
  });

  it('slices CJK text without spaces cleanly by Unicode code point without corrupting surrogate pairs', () => {
    const cjk = '今天天气非常好我们一起去公园散步然后看一部精彩的历史电影吧这个句子非常长需要滑动窗口截取最新部分显示在字幕条上最后两个词是平安';
    const windowed = formatHudOriginalWindow(cjk, 30);
    expect(windowed.startsWith('…')).toBe(true);
    expect(Array.from(windowed).length).toBeLessThanOrEqual(30);
    expect(windowed.endsWith('显示在字幕条上最后两个词是平安')).toBe(true);
  });
});
