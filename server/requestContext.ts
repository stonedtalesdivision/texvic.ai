import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_OWNER_USER_ID = 'owner-primary';

export interface RequestUserContext {
  userId: string;
}

const userContextStorage = new AsyncLocalStorage<RequestUserContext>();

/**
 * Executes a synchronous or async callback scoped to a specific tenant userId.
 */
export function runWithUserContext<T>(userId: string, fn: () => T): T {
  const safeUserId = String(userId || '').trim() || DEFAULT_OWNER_USER_ID;
  return userContextStorage.run({ userId: safeUserId }, fn);
}

/**
 * Returns the active tenant userId for the current request or background cycle.
 * Defaults to DEFAULT_OWNER_USER_ID only when called outside an explicit user scope.
 */
export function getCurrentUserId(): string {
  return userContextStorage.getStore()?.userId || DEFAULT_OWNER_USER_ID;
}

/**
 * Returns true only when executing within the primary server owner's workspace.
 * Non-owner users must NEVER inherit .env fallback credentials or owner branding.
 */
export function isOwnerUser(userId?: string): boolean {
  return (userId || getCurrentUserId()) === DEFAULT_OWNER_USER_ID;
}
