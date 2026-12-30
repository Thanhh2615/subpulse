import { describe, expect, it, vi } from 'vitest';
import {
  VOD_DNR_RULE_ID_MAX,
  VOD_DNR_RULE_ID_MIN,
  createVodHeaderRuleService,
  type DnrApiLike,
  type DnrSessionRule,
} from '../src/background/vod-header-rules';
import { DEFAULT_SETTINGS } from '../src/shared/settings';

function createFakeDnr(initialRules: DnrSessionRule[] = []): {
  api: DnrApiLike;
  rules: Map<number, DnrSessionRule>;
  updateSpy: ReturnType<typeof vi.fn>;
} {
  const rules = new Map<number, DnrSessionRule>(initialRules.map((r) => [r.id, r]));
  const updateSpy = vi.fn(
    async (opts: {
      readonly removeRuleIds?: number[];
      readonly addRules?: DnrSessionRule[];
    }) => {
      for (const id of opts.removeRuleIds ?? []) {
        rules.delete(id);
      }
      for (const rule of opts.addRules ?? []) {
        rules.set(rule.id, rule);
      }
    },
  );
  const api: DnrApiLike = {
    getSessionRules: vi.fn(async () => Array.from(rules.values())),
    updateSessionRules: updateSpy,
  };
  return { api, rules, updateSpy };
}

describe('createVodHeaderRuleService', () => {
  it('installs tightly scoped origin-only Referer session rules per tab and CDN domain', async () => {
    const fake = createFakeDnr();
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-abc-123',
      tabIdNone: -1,
    });

    const applied1 = await service.ensureRuleForTab(
      11,
      'https://cdn-a.video.example/hls/master.m3u8?token=secret',
      'https://watch.site.example/video/42?auth=private_token#top',
      DEFAULT_SETTINGS,
    );
    const applied2 = await service.ensureRuleForTab(
      12,
      'https://cdn-b.other.example/stream.mp4',
      'https://portal.other.example/play',
      DEFAULT_SETTINGS,
    );

    expect(applied1).toBe(true);
    expect(applied2).toBe(true);
    expect(fake.rules.size).toBe(2);

    const allRules = Array.from(fake.rules.values());
    const ruleA = allRules.find((r) => r.condition.requestDomains?.includes('cdn-a.video.example'));
    const ruleB = allRules.find((r) => r.condition.requestDomains?.includes('cdn-b.other.example'));
    expect(ruleA).toBeDefined();
    expect(ruleB).toBeDefined();
    expect(ruleA?.id).toBeGreaterThanOrEqual(VOD_DNR_RULE_ID_MIN);
    expect(ruleA?.id).toBeLessThanOrEqual(VOD_DNR_RULE_ID_MAX);
    expect(ruleA?.id).not.toBe(ruleB?.id);

    // Must lock initiatorDomains, tabIds: [-1], requestDomains, and NEVER include websocket or Origin
    expect(ruleA?.condition.initiatorDomains).toEqual(['ext-abc-123']);
    expect(ruleA?.condition.tabIds).toEqual([-1]);
    expect(ruleA?.condition.requestDomains).toEqual(['cdn-a.video.example']);
    expect(ruleA?.condition.resourceTypes).toEqual(['xmlhttprequest', 'other']);
    expect(ruleA?.condition.resourceTypes).not.toContain('websocket');

    // Referer MUST be stripped to origin + '/' (no path or query token leak, no Origin header)
    expect(ruleA?.action.requestHeaders).toEqual([
      {
        header: 'Referer',
        operation: 'set',
        value: 'https://watch.site.example/',
      },
    ]);

    await service.clearRuleForTab(11);
    expect(ruleA ? fake.rules.has(ruleA.id) : true).toBe(false);
    expect(ruleB ? fake.rules.has(ruleB.id) : false).toBe(true);
  });

  it('excludes STT, LLM, translator, custom OpenAI-compatible, and local companion hosts', async () => {
    const fake = createFakeDnr();
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-abc-123',
      tabIdNone: -1,
    });
    const settings = {
      ...DEFAULT_SETTINGS,
      localHost: '192.168.1.50',
      keys: {
        ...DEFAULT_SETTINGS.keys,
        openaiCompatibleBaseUrl: 'https://llm.custom-proxy.internal/v1',
      },
    };

    const excludedUrls = [
      'https://api.deepgram.com/v1/listen',
      'https://api.groq.com/openai/v1/audio/transcriptions',
      'https://api.openai.com/v1/audio/transcriptions',
      'https://generativelanguage.googleapis.com/v1beta/models',
      'https://translate.googleapis.com/translate_a/single',
      'https://llm.custom-proxy.internal/v1/chat/completions',
      'http://192.168.1.50:8765/transcribe',
      'http://localhost:8080/media.mp4',
      'http://127.0.0.1:8080/media.mp4',
    ];

    for (const url of excludedUrls) {
      const ok = await service.ensureRuleForTab(5, url, 'https://example.com/watch', settings);
      expect(ok).toBe(false);
    }
    expect(fake.rules.size).toBe(0);
  });

  it('reconciles orphan VOD session rules on SW restart without removing unrelated rules', async () => {
    const unrelatedRule: DnrSessionRule = {
      id: 100,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [] },
      condition: { requestDomains: ['unrelated.example'] },
    };
    const orphanRule: DnrSessionRule = {
      id: VOD_DNR_RULE_ID_MIN + 77,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [] },
      condition: { requestDomains: ['stale-cdn.example'] },
    };
    const fake = createFakeDnr([unrelatedRule, orphanRule]);
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-abc-123',
      tabIdNone: -1,
    });

    await service.ensureRuleForTab(
      1,
      'https://fresh-cdn.example/v.mp4',
      'https://site.example/watch',
      DEFAULT_SETTINGS,
    );

    expect(fake.rules.has(100)).toBe(true);
    expect(fake.rules.has(VOD_DNR_RULE_ID_MIN + 77)).toBe(false);
    expect(fake.rules.size).toBe(2);

    await service.clearAllRules();
    expect(fake.rules.has(100)).toBe(true);
    expect(fake.rules.size).toBe(1);
  });

  it('blocks parent-domain rules that would cover an excluded API subdomain and prevents concurrent cold-start reconcile races', async () => {
    let releaseGetRules!: (rules: DnrSessionRule[]) => void;
    let getCalls = 0;
    const rules = new Map<number, DnrSessionRule>([
      [
        VOD_DNR_RULE_ID_MIN + 50,
        {
          id: VOD_DNR_RULE_ID_MIN + 50,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders: [] },
          condition: { requestDomains: ['old.example'] },
        },
      ],
    ]);
    const api: DnrApiLike = {
      getSessionRules: vi.fn(() => {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise<DnrSessionRule[]>((res) => {
            releaseGetRules = res;
          });
        }
        return Promise.resolve(Array.from(rules.values()));
      }),
      updateSessionRules: vi.fn(async (opts) => {
        for (const id of opts.removeRuleIds ?? []) rules.delete(id);
        for (const r of opts.addRules ?? []) rules.set(r.id, r);
      }),
    };

    const service = createVodHeaderRuleService({
      dnrApi: api,
      runtimeId: 'ext-race',
      tabIdNone: -1,
    });

    const settingsWithSubdomainApi = {
      ...DEFAULT_SETTINGS,
      keys: {
        ...DEFAULT_SETTINGS.keys,
        openaiCompatibleBaseUrl: 'https://llm.parent.example/v1',
      },
    };

    // Concurrent cold-start calls must share one reconcilePromise so call 2's rule isn't deleted by call 1
    const p1 = service.ensureRuleForTab(1, 'https://cdn1.site.example/v.mp4', 'https://w.example/', settingsWithSubdomainApi);
    const p2 = service.ensureRuleForTab(2, 'https://cdn2.site.example/v.mp4', 'https://w.example/', settingsWithSubdomainApi);
    releaseGetRules(Array.from(rules.values()));
    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(rules.size).toBe(2);
    expect(getCalls).toBe(1);

    // Parent domain 'parent.example' would also match 'llm.parent.example' -> must be rejected
    const parentOk = await service.ensureRuleForTab(
      3,
      'https://parent.example/video.mp4',
      'https://w.example/',
      settingsWithSubdomainApi,
    );
    expect(parentOk).toBe(false);
  });

  it('deduplicates concurrent ensureRuleForTab calls for the same tab and host key', async () => {
    const fake = createFakeDnr();
    let releaseUpdate!: () => void;
    let signalUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      signalUpdateStarted = resolve;
    });
    const originalUpdate = fake.updateSpy.getMockImplementation();
    let updateCalls = 0;
    fake.updateSpy.mockImplementation(async (opts) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        signalUpdateStarted();
        await new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        });
      }
      await originalUpdate?.(opts);
    });
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-dedupe',
      tabIdNone: -1,
    });

    const p1 = service.ensureRuleForTab(
      4,
      'https://cdn4.example/v.mp4',
      'https://w.example/watch',
      DEFAULT_SETTINGS,
    );
    const p2 = service.ensureRuleForTab(
      4,
      'https://cdn4.example/v.mp4',
      'https://w.example/other',
      DEFAULT_SETTINGS,
    );
    await updateStarted;
    releaseUpdate();
    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(fake.updateSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes ensureRuleForTab and clearAllRules so post-clear rules cannot be wiped or orphaned', async () => {
    const fake = createFakeDnr();
    let releaseFirstUpdate!: () => void;
    let signalFirstUpdateStarted!: () => void;
    const firstUpdateStarted = new Promise<void>((resolve) => {
      signalFirstUpdateStarted = resolve;
    });
    const originalUpdate = fake.updateSpy.getMockImplementation();
    let updateCalls = 0;
    fake.updateSpy.mockImplementation(async (opts) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        signalFirstUpdateStarted();
        await new Promise<void>((resolve) => {
          releaseFirstUpdate = resolve;
        });
      }
      await originalUpdate?.(opts);
    });
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-serialize',
      tabIdNone: -1,
    });

    const pInstallFirst = service.ensureRuleForTab(
      7,
      'https://cdn-first.example/v.mp4',
      'https://watch.example/v/1',
      DEFAULT_SETTINGS,
    );
    await firstUpdateStarted;
    const pClearAll = service.clearAllRules();
    const pInstallAfter = service.ensureRuleForTab(
      8,
      'https://cdn-after.example/v.mp4',
      'https://watch.example/v/2',
      DEFAULT_SETTINGS,
    );
    releaseFirstUpdate();

    const [okFirst, , okAfter] = await Promise.all([pInstallFirst, pClearAll, pInstallAfter]);
    expect(okFirst).toBe(true);
    expect(okAfter).toBe(true);
    expect(fake.rules.size).toBe(1);
    expect(Array.from(fake.rules.values())[0]?.condition.requestDomains).toEqual([
      'cdn-after.example',
    ]);

    const updatesBeforeRepeat = fake.updateSpy.mock.calls.length;
    const repeatOk = await service.ensureRuleForTab(
      8,
      'https://cdn-after.example/v.mp4',
      'https://watch.example/v/2',
      DEFAULT_SETTINGS,
    );
    expect(repeatOk).toBe(true);
    expect(fake.updateSpy.mock.calls.length).toBe(updatesBeforeRepeat);
  });

  it('serializes concurrent ensures for different keys on the same tab in FIFO order', async () => {
    const fake = createFakeDnr();
    let releaseFirstUpdate!: () => void;
    let signalFirstUpdateStarted!: () => void;
    const firstUpdateStarted = new Promise<void>((resolve) => {
      signalFirstUpdateStarted = resolve;
    });
    const originalUpdate = fake.updateSpy.getMockImplementation();
    let updateCalls = 0;
    fake.updateSpy.mockImplementation(async (opts) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        signalFirstUpdateStarted();
        await new Promise<void>((resolve) => {
          releaseFirstUpdate = resolve;
        });
      }
      await originalUpdate?.(opts);
    });
    const service = createVodHeaderRuleService({
      dnrApi: fake.api,
      runtimeId: 'ext-order',
      tabIdNone: -1,
    });

    const pA1 = service.ensureRuleForTab(
      10,
      'https://cdn-a.example/v.mp4',
      'https://w.example/',
      DEFAULT_SETTINGS,
    );
    await firstUpdateStarted;
    const pB = service.ensureRuleForTab(
      10,
      'https://cdn-b.example/v.mp4',
      'https://w.example/',
      DEFAULT_SETTINGS,
    );
    const pA2 = service.ensureRuleForTab(
      10,
      'https://cdn-a.example/v.mp4',
      'https://w.example/',
      DEFAULT_SETTINGS,
    );
    const resolved: string[] = [];
    void pA1.then(() => resolved.push('A1'));
    void pB.then(() => resolved.push('B'));
    void pA2.then(() => resolved.push('A2'));

    releaseFirstUpdate();
    await Promise.all([pA1, pB, pA2]);

    expect(resolved).toEqual(['A1', 'B', 'A2']);
    expect(fake.rules.size).toBe(1);
    expect(Array.from(fake.rules.values())[0]?.condition.requestDomains).toEqual([
      'cdn-a.example',
    ]);
  });
});
