import type { SubPulseSettings } from '../shared/types';

export const VOD_DNR_RULE_ID_MIN = 40_000;
export const VOD_DNR_RULE_ID_SPAN = 9_000;
export const VOD_DNR_RULE_ID_MAX = VOD_DNR_RULE_ID_MIN + VOD_DNR_RULE_ID_SPAN - 1;

export interface DnrHeaderModification {
  readonly header: string;
  readonly operation: 'set' | 'append' | 'remove';
  readonly value?: string;
}

export interface DnrSessionRule {
  readonly id: number;
  readonly priority: number;
  readonly action: {
    readonly type: 'modifyHeaders';
    readonly requestHeaders: DnrHeaderModification[];
  };
  readonly condition: {
    readonly initiatorDomains?: string[];
    readonly tabIds?: number[];
    readonly requestDomains?: string[];
    readonly resourceTypes?: string[];
  };
}

export interface DnrApiLike {
  getSessionRules(): Promise<DnrSessionRule[]>;
  updateSessionRules(options: {
    readonly removeRuleIds?: number[];
    readonly addRules?: DnrSessionRule[];
  }): Promise<void>;
}

export interface VodHeaderRuleService {
  ensureRuleForTab(
    tabId: number,
    mediaUrl: string,
    pageUrl: string,
    settings: SubPulseSettings,
  ): Promise<boolean>;
  clearRuleForTab(tabId: number): Promise<void>;
  clearAllRules(): Promise<void>;
}

export interface VodHeaderRuleServiceDeps {
  readonly dnrApi?: DnrApiLike | null;
  readonly runtimeId?: string;
  readonly tabIdNone?: number;
}

const STATIC_EXCLUDED_DOMAINS: readonly string[] = [
  'api.deepgram.com',
  'deepgram.com',
  'api.groq.com',
  'groq.com',
  'api.openai.com',
  'openai.com',
  'generativelanguage.googleapis.com',
  'translate.googleapis.com',
  'googleapis.com',
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
];

function computeRuleIdForTab(tabId: number): number {
  const safeTabId = Math.max(0, Math.floor(Math.abs(tabId)));
  return VOD_DNR_RULE_ID_MIN + (safeTabId % VOD_DNR_RULE_ID_SPAN);
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function matchesDomainOrSubdomain(host: string, excluded: string): boolean {
  const cleanHost = normalizeHost(host);
  const cleanExcluded = normalizeHost(excluded);
  if (!cleanHost || !cleanExcluded) {
    return false;
  }
  return cleanHost === cleanExcluded || cleanHost.endsWith(`.${cleanExcluded}`);
}

function collectExcludedDomains(settings: SubPulseSettings): string[] {
  const list = [...STATIC_EXCLUDED_DOMAINS];
  const localHost = normalizeHost(settings.localHost);
  if (localHost) {
    list.push(localHost);
  }
  const compatBase = settings.keys.openaiCompatibleBaseUrl.trim();
  if (compatBase) {
    try {
      const parsed = new URL(compatBase);
      const host = normalizeHost(parsed.hostname);
      if (host) {
        list.push(host);
      }
    } catch {
      // Ignore invalid custom URL
    }
  }
  return list;
}

function resolveDefaultDnrApi(): DnrApiLike | null {
  if (
    typeof chrome === 'undefined' ||
    !chrome.declarativeNetRequest ||
    typeof chrome.declarativeNetRequest.updateSessionRules !== 'function' ||
    typeof chrome.declarativeNetRequest.getSessionRules !== 'function'
  ) {
    return null;
  }
  return {
    getSessionRules: async () => {
      const rules = await chrome.declarativeNetRequest.getSessionRules();
      return rules.map((r) => ({
        id: r.id,
        priority: r.priority ?? 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [],
        },
        condition: {
          initiatorDomains: r.condition.initiatorDomains,
          tabIds: r.condition.tabIds,
          requestDomains: r.condition.requestDomains,
          resourceTypes: r.condition.resourceTypes,
        },
      }));
    },
    updateSessionRules: async (options) => {
      const addRules: chrome.declarativeNetRequest.Rule[] | undefined = options.addRules?.map(
        (rule) => ({
          id: rule.id,
          priority: rule.priority,
          action: {
            type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
            requestHeaders: rule.action.requestHeaders.map((h) => ({
              header: h.header,
              operation: chrome.declarativeNetRequest.HeaderOperation.SET,
              value: h.value,
            })),
          },
          condition: {
            initiatorDomains: rule.condition.initiatorDomains,
            tabIds: rule.condition.tabIds,
            requestDomains: rule.condition.requestDomains,
            resourceTypes: [
              chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
              chrome.declarativeNetRequest.ResourceType.OTHER,
            ],
          },
        }),
      );
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: options.removeRuleIds,
        addRules,
      });
    },
  };
}

export function createVodHeaderRuleService(
  deps: VodHeaderRuleServiceDeps = {},
): VodHeaderRuleService {
  const activeRuleByTab = new Map<number, { readonly ruleId: number; readonly key: string }>();
  let reconcilePromise: Promise<void> | null = null;
  let opTail: Promise<void> | null = null;

  function getApi(): DnrApiLike | null {
    if (deps.dnrApi !== undefined) {
      return deps.dnrApi;
    }
    return resolveDefaultDnrApi();
  }

  function getRuntimeId(): string {
    if (deps.runtimeId !== undefined) {
      return deps.runtimeId;
    }
    return typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : '';
  }

  function getTabIdNone(): number {
    if (deps.tabIdNone !== undefined) {
      return deps.tabIdNone;
    }
    return typeof chrome !== 'undefined' && chrome.tabs?.TAB_ID_NONE !== undefined
      ? chrome.tabs.TAB_ID_NONE
      : -1;
  }

  function trackSerialized<T>(result: Promise<T>): Promise<T> {
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    opTail = tail;
    void tail.then(() => {
      if (opTail === tail) {
        opTail = null;
      }
    });
    return result;
  }

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    return trackSerialized(opTail === null ? fn() : opTail.then(fn));
  }

  function reconcileOrphanRules(api: DnrApiLike): Promise<void> {
    if (reconcilePromise) {
      return reconcilePromise;
    }
    reconcilePromise = (async () => {
      try {
        const existing = await api.getSessionRules();
        const trackedIds = new Set(Array.from(activeRuleByTab.values(), (entry) => entry.ruleId));
        const orphanIds = existing
          .map((rule) => rule.id)
          .filter(
            (id) =>
              id >= VOD_DNR_RULE_ID_MIN &&
              id <= VOD_DNR_RULE_ID_MAX &&
              !trackedIds.has(id),
          );
        if (orphanIds.length > 0) {
          await api.updateSessionRules({ removeRuleIds: orphanIds });
        }
      } catch {
        // Ignore DNR reconcile failure
      }
    })();
    return reconcilePromise;
  }

  async function clearRuleForTabNow(tabId: number, api: DnrApiLike | null): Promise<void> {
    const tracked = activeRuleByTab.get(tabId);
    const ruleId = tracked?.ruleId ?? computeRuleIdForTab(tabId);
    activeRuleByTab.delete(tabId);
    if (!api) {
      return;
    }
    try {
      await api.updateSessionRules({ removeRuleIds: [ruleId] });
    } catch {
      // Ignore cleanup errors
    }
  }

  async function ensureRuleForTabImpl(
    tabId: number,
    mediaUrl: string,
    pageUrl: string,
    settings: SubPulseSettings,
    api: DnrApiLike,
    runtimeId: string,
  ): Promise<boolean> {
    await reconcileOrphanRules(api);

    let parsedMedia: URL;
    let parsedPage: URL;
    try {
      parsedMedia = new URL(mediaUrl);
      parsedPage = new URL(pageUrl);
    } catch {
      return false;
    }

    if (
      (parsedMedia.protocol !== 'http:' && parsedMedia.protocol !== 'https:') ||
      (parsedPage.protocol !== 'http:' && parsedPage.protocol !== 'https:')
    ) {
      return false;
    }

    const mediaHost = normalizeHost(parsedMedia.hostname);
    if (!mediaHost) {
      return false;
    }

    const excludedDomains = collectExcludedDomains(settings);
    // Reject both when mediaHost is a subdomain of an excluded domain AND when an excluded
    // domain is a subdomain of mediaHost (since Chrome requestDomains matches subdomains too).
    if (
      excludedDomains.some(
        (domain) =>
          matchesDomainOrSubdomain(mediaHost, domain) ||
          matchesDomainOrSubdomain(domain, mediaHost),
      )
    ) {
      await clearRuleForTabNow(tabId, api);
      return false;
    }

    const originReferer = `${parsedPage.origin}/`;
    const ruleId = computeRuleIdForTab(tabId);
    const cacheKey = `${mediaHost}|${originReferer}`;
    const existing = activeRuleByTab.get(tabId);
    if (existing && existing.ruleId === ruleId && existing.key === cacheKey) {
      return true;
    }

    const rule: DnrSessionRule = {
      id: ruleId,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          {
            header: 'Referer',
            operation: 'set',
            value: originReferer,
          },
        ],
      },
      condition: {
        initiatorDomains: [runtimeId],
        tabIds: [getTabIdNone()],
        requestDomains: [mediaHost],
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    };

    try {
      await api.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [rule],
      });
      activeRuleByTab.set(tabId, { ruleId, key: cacheKey });
      return true;
    } catch {
      activeRuleByTab.delete(tabId);
      return false;
    }
  }

  return {
    async ensureRuleForTab(
      tabId: number,
      mediaUrl: string,
      pageUrl: string,
      settings: SubPulseSettings,
    ): Promise<boolean> {
      const api = getApi();
      const runtimeId = getRuntimeId();
      if (!api || !runtimeId || tabId < 0) {
        return false;
      }
      return runSerialized(() =>
        ensureRuleForTabImpl(tabId, mediaUrl, pageUrl, settings, api, runtimeId),
      );
    },

    async clearRuleForTab(tabId: number): Promise<void> {
      return runSerialized(() => clearRuleForTabNow(tabId, getApi()));
    },

    async clearAllRules(): Promise<void> {
      return runSerialized(async () => {
        activeRuleByTab.clear();
        const api = getApi();
        if (!api) {
          return;
        }
        try {
          const existing = await api.getSessionRules();
          const vodIds = existing
            .map((r) => r.id)
            .filter((id) => id >= VOD_DNR_RULE_ID_MIN && id <= VOD_DNR_RULE_ID_MAX);
          if (vodIds.length > 0) {
            await api.updateSessionRules({ removeRuleIds: vodIds });
          }
        } catch {
          // Ignore cleanup errors
        }
      });
    },
  };
}
