import config from '../config/index.js';

const GROUP_URL = /\/servers\/([a-f0-9-]{36})$/i;

/** The columns of a servers row that decide its Group id. */
export interface GroupRow {
  id: string;
  ap_id?: string | null;
  is_local_server?: boolean | null;
}

/**
 * The Group id of a servers row: the ap_id of a copy of a server hosted elsewhere, else this
 * instance's actor URL.
 */
export function groupIdOf(server: GroupRow): string {
  return server.is_local_server === false && typeof server.ap_id === 'string' && /^https?:\/\//i.test(server.ap_id)
    ? server.ap_id
    : `https://${config.INSTANCE_DOMAIN}/servers/${server.id}`;
}

/** The server's id on its host: the UUID of a /servers/<uuid> Group id, else the row's id. */
export function hostServerId(server: GroupRow): string {
  return groupIdOf(server).match(GROUP_URL)?.[1] ?? server.id;
}

/** The UUID of a /servers/<uuid> Group id; undefined for any other URL. */
export function groupUuid(groupUrl: string): string | undefined {
  return groupUrl.match(GROUP_URL)?.[1];
}
