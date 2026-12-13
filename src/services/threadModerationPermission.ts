import { Permission } from '@/services/RoleService'
import { hasCapability } from '@/services/instanceCapabilities'

/**
 * The permission that locks, closes and deletes others' threads and writes in a locked one:
 * MANAGE_THREADS, or MANAGE_CHANNELS on an instance before 1.9.10, which has no MANAGE_THREADS.
 */
export const threadModerationPermission = (): Permission =>
  hasCapability('forum-channels') ? Permission.MANAGE_THREADS : Permission.MANAGE_CHANNELS
