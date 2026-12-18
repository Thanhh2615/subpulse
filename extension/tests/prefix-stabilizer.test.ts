import { describe, expect, it } from 'vitest';
import { createPrefixStabilizer } from '../src/core/prefix-stabilizer';

describe('createPrefixStabilizer', () => {
  it('locks only agreed common prefix across consecutive interims without regression', () => {
    const stabilizer = createPrefixStabilizer();

    const step1 = stabilizer.pushInterim('Xin chào các bạn');
    expect(step1.stableText).toBe('');
    expect(step1.unstableText).toBe('Xin chào các bạn');

    const step2 = stabilizer.pushInterim('Xin chào mọi người');
    expect(step2.stableText).toBe('Xin chào');
    expect(step2.unstableText).toBe('mọi người');
    expect(step2.newlyStabilizedText).toBe('Xin chào');

    // Even if recognizer slightly revises confirmed word, stableText does not drop backwards
    const step3 = stabilizer.pushInterim('Xin chào tất cả');
    expect(step3.stableText).toBe('Xin chào');
    expect(step3.unstableText).toBe('tất cả');

    const step4 = stabilizer.pushInterim('Xin chào tất cả mọi người hôm nay');
    expect(step4.stableText).toBe('Xin chào tất cả');
    expect(step4.unstableText).toBe('mọi người hôm nay');
    expect(step4.newlyStabilizedText).toBe('tất cả');

    const committed = stabilizer.commitFinal('Xin chào tất cả mọi người hôm nay nhé');
    expect(committed.stableText).toBe('Xin chào tất cả mọi người hôm nay nhé');
    expect(committed.unstableText).toBe('');
    expect(committed.newlyStabilizedText).toBe('mọi người hôm nay nhé');

    // Fresh utterance starts clean
    const nextUtterance = stabilizer.pushInterim('Next scene begins');
    expect(nextUtterance.stableText).toBe('');
    expect(nextUtterance.unstableText).toBe('Next scene begins');
  });

  it('handles spaced UTF-8 Vietnamese/CJK tokens safely', () => {
    const stabilizer = createPrefixStabilizer();
    stabilizer.pushInterim('Chúng tôi đang');
    const step2 = stabilizer.pushInterim('Chúng tôi đã đến');
    expect(step2.stableText).toBe('Chúng tôi');
    expect(step2.unstableText).toBe('đã đến');
  });

  it('does not corrupt single-word Latin interims into spaced characters when more words arrive', () => {
    const stabilizer = createPrefixStabilizer();

    stabilizer.pushInterim('Hello');
    const step2 = stabilizer.pushInterim('Hello');
    expect(step2.stableText).toBe('Hello');

    const step3 = stabilizer.pushInterim('Hello how are you today');
    expect(step3.stableText).toBe('Hello');
    expect(step3.unstableText).toBe('how are you today');
  });
});
