import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { url } from '@kit.ArkTS';

const STORE_NAME = 'tv_hosts';
const RECENT_KEY = 'recentOrigins';
const ACTIVE_KEY = 'activeOrigin';
const MAX_RECENT = 6;

export interface TvHostTarget {
  origin: string;
  pairingUrl: string;
}

export function parseTvHost(input: string): TvHostTarget | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0 || /[\\\s]/.test(trimmed)) {
    return undefined;
  }
  try {
    const parsed = url.URL.parseURL(trimmed.includes('://') ? trimmed : 'http://' + trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname || parsed.username || parsed.password) {
      return undefined;
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    if (path === '/pair') {
      return { origin: parsed.origin, pairingUrl: parsed.href };
    }
    if ((path === '' || path === '/tv') && !parsed.hash && !parsed.search) {
      return { origin: parsed.origin, pairingUrl: '' };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface TvHostHistory {
  recent: string[];
  active: string;
}

export class HostStore {
  private readonly context: common.Context;

  constructor(context: common.Context) {
    this.context = context;
  }

  load(): TvHostHistory | undefined {
    try {
      const store = preferences.getPreferencesSync(this.context, { name: STORE_NAME });
      const savedRecent = store.getSync(RECENT_KEY, [] as string[]);
      const savedActive = store.getSync(ACTIVE_KEY, '');
      const recent: string[] = [];
      if (Array.isArray(savedRecent)) {
        for (const item of savedRecent as string[]) {
          if (parseTvHost(item)?.origin === item && !recent.includes(item)) {
            recent.push(item);
          }
          if (recent.length === MAX_RECENT) {
            break;
          }
        }
      }
      const active = typeof savedActive === 'string' && recent.includes(savedActive) ? savedActive : '';
      return { recent, active };
    } catch {
      return undefined;
    }
  }

  remember(origin: string): string[] | undefined {
    const recent = this.load()?.recent.filter((host: string) => host !== origin) ?? [];
    recent.unshift(origin);
    return this.save(recent.slice(0, MAX_RECENT), origin);
  }

  remove(origin: string): string[] | undefined {
    const history = this.load();
    return history ? this.save(
      history.recent.filter((host: string) => host !== origin),
      history.active === origin ? '' : history.active
    ) : undefined;
  }

  private save(recent: string[], active: string): string[] | undefined {
    try {
      const store = preferences.getPreferencesSync(this.context, { name: STORE_NAME });
      store.putSync(RECENT_KEY, recent);
      store.putSync(ACTIVE_KEY, active);
      store.flushSync();
      return recent;
    } catch {
      return undefined;
    }
  }
}
