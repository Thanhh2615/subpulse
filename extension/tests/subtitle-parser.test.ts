import { describe, expect, it } from 'vitest';
import {
  detectSubtitleFormat,
  looksLikeFragmentedAsr,
  mergeAsrCueFragments,
  normalizeAndSortCues,
  parseHlsSubtitlePlaylist,
  parseSubtitles,
  type AsrMergeOptions,
} from '../src/core/subtitle-parser';

describe('parseSubtitles', () => {
  it('parses WebVTT with headers, NOTE comments, cue settings, and inline tags', () => {
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      'Language: en',
      '',
      'NOTE Ignore this comment block',
      'second note line',
      '',
      '00:01.200 --> 00:04.500 align:start position:0%',
      '<c>Hello</c> <i>world &amp; friends</i>',
      '',
      '2',
      '00:01:05.000 --> 00:01:08.250',
      'It&#39;s &quot;working&quot;!',
      '',
    ].join('\n');

    const cues = parseSubtitles(vtt, 'vtt');
    expect(cues).toEqual([
      { startSec: 1.2, endSec: 4.5, text: 'Hello world & friends' },
      { startSec: 65, endSec: 68.25, text: 'It\'s "working"!' },
    ]);
  });

  it('parses SRT with comma decimal separators and multi-line text', () => {
    const srt = [
      '1',
      '00:00:02,500 --> 00:00:05,000',
      'First line',
      'Second line',
      '',
      '2',
      '00:00:06,100 --> 00:00:08,900',
      'After pause',
    ].join('\r\n');

    const cues = parseSubtitles(srt, 'srt');
    expect(cues).toEqual([
      { startSec: 2.5, endSec: 5.0, text: 'First line Second line' },
      { startSec: 6.1, endSec: 8.9, text: 'After pause' },
    ]);
  });

  it('parses YouTube json3 timedtext payloads and skips empty musical/newline segs', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 1200, dDurationMs: 2500, segs: [{ utf8: 'Welcome ' }, { utf8: 'home.' }] },
        { tStartMs: 3900, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
        { tStartMs: 5000, segs: [{ utf8: 'No explicit duration' }] },
      ],
    });

    const cues = parseSubtitles(json3, 'json3');
    expect(cues).toEqual([
      { startSec: 1.2, endSec: 3.7, text: 'Welcome home.' },
      { startSec: 5, endSec: 9, text: 'No explicit duration' },
    ]);
  });

  it('parses TTML / DFXP XML cues', () => {
    const ttml = `<?xml version="1.0" encoding="utf-8"?>
      <tt xmlns="http://www.w3.org/ns/ttml">
        <body><div>
          <p begin="00:00:10.500" end="00:00:13.000">Watch<br/>out!</p>
          <p begin="15.2s" dur="2.3s">Hold on &amp; breathe</p>
        </div></body>
      </tt>`;

    const cues = parseSubtitles(ttml, 'ttml');
    expect(cues).toEqual([
      { startSec: 10.5, endSec: 13.0, text: 'Watch out!' },
      { startSec: 15.2, endSec: 17.5, text: 'Hold on & breathe' },
    ]);
  });

  it('auto-detects formats, sorts out-of-order cues, and deduplicates rolling duplicates', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:10.000 --> 00:12.000',
      'Later line',
      '',
      '00:02.000 --> 00:04.000',
      'Same line',
      '',
      '00:02.000 --> 00:04.000',
      'Same line',
    ].join('\n');

    const cues = parseSubtitles(vtt);
    expect(cues).toEqual([
      { startSec: 2, endSec: 4, text: 'Same line' },
      { startSec: 10, endSec: 12, text: 'Later line' },
    ]);
  });

  it('auto-detects and parses YouTube srv3 (<p t/d> + <s>) and srv1 (<text start/dur>) XML payloads', () => {
    const srv3 = `<?xml version="1.0" encoding="utf-8"?>
      <timedtext format="3">
        <body>
          <p t="1200" d="2500"><s>Hello </s><s>YouTube &amp; viewers</s></p>
          <p t="5000">Plain cue default duration</p>
        </body>
      </timedtext>`;

    expect(parseSubtitles(srv3)).toEqual([
      { startSec: 1.2, endSec: 3.7, text: 'Hello YouTube & viewers' },
      { startSec: 5, endSec: 9, text: 'Plain cue default duration' },
    ]);

    const srv1 = `<?xml version="1.0" encoding="utf-8"?>
      <transcript>
        <text start="1.5" dur="2.5">Line &amp; one</text>
        <text start="4.25" dur="1.75">Line two</text>
      </transcript>`;

    expect(parseSubtitles(srv1)).toEqual([
      { startSec: 1.5, endSec: 4, text: 'Line & one' },
      { startSec: 4.25, endSec: 6, text: 'Line two' },
    ]);
  });

  it('strips zero-width chars and non-speech sound tokens while preserving surrounding speech', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:01.000 --> 00:03.000',
      'on [music] the paid\u200B plans.',
      '',
      '00:03.500 --> 00:05.000',
      '♪ [Music] [ÂM NHẠC] (Applause) ♪',
      '',
      '00:05.500 --> 00:08.000',
      'Great job [cheering] [vỗ tay] [tiếng cười] (laughter) everyone\uFEFF!',
      '',
      '00:08.500 --> 00:10.000',
      '[groaning] [sighs] (music) ♫ Still speaking [laughter]',
    ].join('\n');

    expect(parseSubtitles(vtt, 'vtt')).toEqual([
      { startSec: 1, endSec: 3, text: 'on the paid plans.' },
      { startSec: 5.5, endSec: 8, text: 'Great job everyone!' },
      { startSec: 8.5, endSec: 10, text: 'Still speaking' },
    ]);
  });

  it('computes smart fallback duration in json3 from next valid event capped at 4000ms', () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 1000, segs: [{ utf8: 'First fragment' }] },
        { tStartMs: 2200, dDurationMs: 0, segs: [{ utf8: 'Second fragment' }] },
        { tStartMs: 3500, segs: [{ utf8: '\n' }] },
        { tStartMs: 9500, segs: [{ utf8: 'After long pause' }] },
        { tStartMs: 15000, segs: [{ utf8: 'Final line' }] },
      ],
    });

    expect(parseSubtitles(json3, 'json3')).toEqual([
      { startSec: 1, endSec: 2.2, text: 'First fragment' },
      { startSec: 2.2, endSec: 6.2, text: 'Second fragment' },
      { startSec: 9.5, endSec: 13.5, text: 'After long pause' },
      { startSec: 15, endSec: 19, text: 'Final line' },
    ]);
  });

  it('clamps overlapping cue endSec to next startSec without collapsing equal startSec cues', () => {
    const normalized = normalizeAndSortCues([
      { startSec: 1, endSec: 5, text: 'Rolling A' },
      { startSec: 2.5, endSec: 6, text: 'Rolling B' },
      { startSec: 6, endSec: 8, text: 'Same start 1' },
      { startSec: 6, endSec: 9, text: 'Same start 2' },
    ]);

    expect(normalized).toEqual([
      { startSec: 1, endSec: 2.5, text: 'Rolling A' },
      { startSec: 2.5, endSec: 6, text: 'Rolling B' },
      { startSec: 6, endSec: 8, text: 'Same start 1' },
      { startSec: 6, endSec: 9, text: 'Same start 2' },
    ]);
  });

  it('does not auto-merge fragmented cues inside parseSubtitles', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:01.000 --> 00:02.000',
      'We are',
      '',
      '00:02.100 --> 00:03.200',
      'building something',
      '',
      '00:03.300 --> 00:04.400',
      'very cool',
      '',
      '00:04.500 --> 00:05.600',
      'right now.',
    ].join('\n');

    expect(parseSubtitles(vtt)).toHaveLength(4);
  });
});

describe('looksLikeFragmentedAsr', () => {
  it('detects fragmented ASR cues (>=4 cues, median <3.5s, <25% terminal punctuation)', () => {
    expect(
      looksLikeFragmentedAsr([
        { startSec: 0, endSec: 1.5, text: 'hello' },
        { startSec: 1.5, endSec: 3.0, text: 'world' },
        { startSec: 3.0, endSec: 4.5, text: 'today' },
      ]),
    ).toBe(false);

    expect(
      looksLikeFragmentedAsr([
        { startSec: 0, endSec: 4.0, text: 'long cue one' },
        { startSec: 4.0, endSec: 8.0, text: 'long cue two' },
        { startSec: 8.0, endSec: 12.0, text: 'long cue three' },
        { startSec: 12.0, endSec: 16.0, text: 'long cue four' },
      ]),
    ).toBe(false);

    // 1 / 4 = 25% punctuated -> NOT < 25%
    expect(
      looksLikeFragmentedAsr([
        { startSec: 0, endSec: 1.5, text: 'one' },
        { startSec: 1.5, endSec: 3.0, text: 'two' },
        { startSec: 3.0, endSec: 4.5, text: 'three' },
        { startSec: 4.5, endSec: 6.0, text: 'four.' },
      ]),
    ).toBe(false);

    // 1 / 5 = 20% < 25%, median = 1.5s < 3.5s
    expect(
      looksLikeFragmentedAsr([
        { startSec: 0, endSec: 1.5, text: 'welcome' },
        { startSec: 1.5, endSec: 3.0, text: 'to the' },
        { startSec: 3.0, endSec: 4.5, text: 'video' },
        { startSec: 4.5, endSec: 6.0, text: 'channel' },
        { startSec: 6.0, endSec: 7.5, text: 'today.' },
      ]),
    ).toBe(true);
  });
});

describe('mergeAsrCueFragments', () => {
  it('merges ASR fragments across gaps <= 1.0s and stops on punctuation, speaker markers, gap, span, and word limits', () => {
    const cues = [
      { startSec: 1.0, endSec: 2.2, text: 'We are going' },
      { startSec: 3.2, endSec: 4.5, text: 'to deploy this.' }, // gap = 3.2 - 2.2 = 1.0 (IEEE-754 edge!)
      { startSec: 4.6, endSec: 5.5, text: 'Wait for it' }, // prev had terminal '.'
      { startSec: 5.6, endSec: 6.6, text: '>> Speaker two starts' }, // speaker marker
      { startSec: 6.7, endSec: 7.5, text: 'and continues' },
      { startSec: 9.0, endSec: 10.0, text: 'after long gap' }, // gap 1.5 > 1.0
      { startSec: 10.2, endSec: 14.0, text: 'stays within span' },
      { startSec: 14.1, endSec: 17.0, text: 'exceeds max duration.' }, // 17.0 - 9.0 = 8.0 > 7.5, ends with '.'
      { startSec: 17.2, endSec: 18.0, text: 'one two three four five' },
      { startSec: 18.1, endSec: 19.0, text: 'six seven eight nine ten' },
      { startSec: 19.1, endSec: 20.0, text: 'eleven twelve thirteen fourteen fifteen sixteen' }, // > 15 words total
    ];

    expect(mergeAsrCueFragments(cues)).toEqual([
      { startSec: 1.0, endSec: 4.5, text: 'We are going to deploy this.' },
      { startSec: 4.6, endSec: 5.5, text: 'Wait for it' },
      { startSec: 5.6, endSec: 7.5, text: '>> Speaker two starts and continues' },
      { startSec: 9.0, endSec: 14.0, text: 'after long gap stays within span' },
      { startSec: 14.1, endSec: 17.0, text: 'exceeds max duration.' },
      { startSec: 17.2, endSec: 19.0, text: 'one two three four five six seven eight nine ten' },
      { startSec: 19.1, endSec: 20.0, text: 'eleven twelve thirteen fourteen fifteen sixteen' },
    ]);
  });

  it('merges CJK fragments without spaces and respects maxCjkChars and custom options', () => {
    const opts: AsrMergeOptions = {
      maxGapSec: 0.8,
      maxWords: 6,
      maxCjkChars: 10,
      maxDurationSec: 6,
    };

    const jaCues = [
      { startSec: 0, endSec: 1.2, text: '今日は' },
      { startSec: 1.3, endSec: 2.4, text: '天気' },
      { startSec: 2.5, endSec: 3.5, text: 'ですね。' }, // total 9 chars <= 10, ends with 。
      { startSec: 3.6, endSec: 4.8, text: '明日も晴れます' }, // 7 chars
      { startSec: 4.9, endSec: 5.9, text: 'よきっと' }, // 7 + 4 = 11 > 10
    ];

    expect(mergeAsrCueFragments(jaCues, opts)).toEqual([
      { startSec: 0, endSec: 3.5, text: '今日は天気ですね。' },
      { startSec: 3.6, endSec: 4.8, text: '明日も晴れます' },
      { startSec: 4.9, endSec: 5.9, text: 'よきっと' },
    ]);

    const dashSpeaker = [
      { startSec: 0, endSec: 1, text: 'Hello' },
      { startSec: 1.1, endSec: 2, text: '- Second speaker' },
    ];
    expect(mergeAsrCueFragments(dashSpeaker)).toEqual(dashSpeaker);
  });
});

describe('detectSubtitleFormat and parseHlsSubtitlePlaylist', () => {
  it('sniffs magic bytes for vtt, json3, ttml, m3u8, srt, and returns null for HTML/JS/plain text', () => {
    expect(detectSubtitleFormat('\uFEFF  WEBVTT\n\n00:01.000 --> 00:02.000\nHi')).toBe('vtt');
    expect(detectSubtitleFormat('{"wireMagic":"pb3","events":[]}')).toBe('json3');
    expect(detectSubtitleFormat('<?xml version="1.0"?><tt><body></body></tt>')).toBe('ttml');
    expect(detectSubtitleFormat('<timedtext format="3"></timedtext>')).toBe('ttml');
    expect(detectSubtitleFormat('<transcript><text start="1" dur="2">Hi</text></transcript>')).toBe('ttml');
    expect(detectSubtitleFormat('  #EXTM3U\n#EXT-X-TARGETDURATION:6')).toBe('m3u8');
    expect(detectSubtitleFormat('1\n00:00:01,000 --> 00:00:03,000\nHello')).toBe('srt');

    expect(detectSubtitleFormat('<!DOCTYPE html><html><body>404</body></html>')).toBeNull();
    expect(detectSubtitleFormat('window.__data = {"events": []};')).toBeNull();
    expect(detectSubtitleFormat('{"error":"not_found"}')).toBeNull();
    expect(detectSubtitleFormat('plain random text without timestamps')).toBeNull();

    expect(parseSubtitles('<html><body>Not a subtitle</body></html>')).toEqual([]);
    expect(parseSubtitles('#EXTM3U\n#EXTINF:6,\nseg1.vtt')).toEqual([]);
  });

  it('parses HLS subtitle playlists, resolves unique subtitle segment URLs, ignores # lines, rejects video segments, and caps at 400', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,NAME="English",URI="ignored_comment.vtt"',
      '#EXTINF:6.0,',
      'seg1.vtt?token=1',
      '#EXTINF:6.0,',
      'seg1.vtt?token=1',
      'https://other.cdn.example/subs/seg2.webvtt',
      '../shared/caption-3.ttml',
      'chunk_video.ts',
      '720p/stream.m3u8',
      'javascript:alert(1)',
    ].join('\n');

    expect(
      parseHlsSubtitlePlaylist(playlist, 'https://cdn.example/hls/en/playlist.m3u8'),
    ).toEqual([
      'https://cdn.example/hls/en/seg1.vtt?token=1',
      'https://other.cdn.example/subs/seg2.webvtt',
      'https://cdn.example/hls/shared/caption-3.ttml',
    ]);

    const manyLines = ['#EXTM3U'];
    for (let i = 0; i < 450; i += 1) {
      manyLines.push(`seg_${i}.vtt`);
    }
    const capped = parseHlsSubtitlePlaylist(
      manyLines.join('\n'),
      'https://cdn.example/hls/playlist.m3u8',
    );
    expect(capped).toHaveLength(400);
    expect(capped[0]).toBe('https://cdn.example/hls/seg_0.vtt');
    expect(capped[399]).toBe('https://cdn.example/hls/seg_399.vtt');
  });

  it('safely ignores out-of-range numeric HTML entities and respects attribute word boundaries in srv3 XML', () => {
    const vttWithBadEntity = 'WEBVTT\n\n00:01.000 --> 00:03.000\nSafe &#9999999; &#x110000; text';
    expect(() => parseSubtitles(vttWithBadEntity, 'vtt')).not.toThrow();
    expect(parseSubtitles(vttWithBadEntity, 'vtt')[0]?.text).toContain('Safe');

    const srv3 = '<timedtext format="3"><body><p id="12" t="1240" d="3500">Hello world</p></body></timedtext>';
    const cues = parseSubtitles(srv3, 'ttml');
    expect(cues).toEqual([
      { startSec: 1.24, endSec: 4.74, text: 'Hello world' },
    ]);
  });
});
