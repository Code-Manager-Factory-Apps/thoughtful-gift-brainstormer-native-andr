import type { NativeGateway, PlatformPorts, StorageAdapter } from './contracts';

const isTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

class BrowserStorage implements StorageAdapter {
  private readonly listeners = new Set<(key: string) => void>();

  async get(key: string): Promise<string | undefined> {
    return window.localStorage.getItem(key) ?? undefined;
  }

  async set(key: string, value: string): Promise<void> {
    window.localStorage.setItem(key, value);
    this.notify(key);
  }

  async remove(key: string): Promise<void> {
    window.localStorage.removeItem(key);
    this.notify(key);
  }

  subscribe(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    const onStorage = (event: StorageEvent): void => {
      if (event.key) listener(event.key);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      this.listeners.delete(listener);
      window.removeEventListener('storage', onStorage);
    };
  }

  private notify(key: string): void {
    this.listeners.forEach((listener) => listener(key));
  }
}

const nativeGateway: NativeGateway = {
  get available(): boolean {
    return isTauri();
  },
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (!isTauri()) throw new Error('Native commands are unavailable in the browser.');
    // Keep the native package out of the web startup path; load it only after the Tauri guard.
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(command, args);
  },
};

export function createPlatformPorts(): PlatformPorts {
  return {
    native: nativeGateway,
    storage: new BrowserStorage(),
    async shareText(title, text) {
      if (typeof navigator !== 'undefined' && navigator.share) {
        try {
          await navigator.share({ title, text });
          return 'shared';
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled';
        }
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(`${title}\n${text}`);
        return 'copied';
      }
      return 'cancelled';
    },
  };
}
